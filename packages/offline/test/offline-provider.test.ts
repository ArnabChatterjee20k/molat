import "fake-indexeddb/auto";
import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { clearLocalCopy, OfflineProvider, type OfflineProviderOptions } from "../src/index.ts";
import { startTestServer, type TestServer } from "./collab-test-server.ts";

const fastTiming = {
  initialRetryDelayMs: 20,
  maxRetryDelayMs: 100,
  heartbeatIntervalMs: 5_000,
  replyTimeoutMs: 600,
  confirmDelayMs: 5,
  leaderLeaseMs: 300,
};

let testCount = 0;
const providers: OfflineProvider[] = [];
const servers: TestServer[] = [];
const restorers: (() => void)[] = [];

afterEach(async () => {
  for (const restore of restorers.splice(0)) restore();
  await Promise.all(providers.splice(0).map((provider) => provider.destroy()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A database and document id of its own for each test, so tests can't see each other's data or tabs. */
function newSetup() {
  testCount += 1;
  return { databaseName: `agent-offline-db-${testCount}`, documentId: `doc-${testCount}` };
}

function open(options: Partial<OfflineProviderOptions> & { databaseName: string; documentId: string }): OfflineProvider {
  const provider = new OfflineProvider({ doc: new Y.Doc(), timing: fastTiming, ...options });
  providers.push(provider);
  return provider;
}

async function serve(options: Parameters<typeof startTestServer>[0] = {}): Promise<TestServer> {
  const server = await startTestServer(options);
  servers.push(server);
  return server;
}

async function stop(server: TestServer): Promise<void> {
  servers.splice(servers.indexOf(server), 1);
  await server.close();
}

async function closeProvider(provider: OfflineProvider): Promise<void> {
  providers.splice(providers.indexOf(provider), 1);
  await provider.destroy();
}

/** A port nothing listens on (yet), for a server that is "down". */
async function unusedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function text(doc: Y.Doc): string {
  return doc.getText("body").toString();
}

function type(provider: OfflineProvider, value: string): void {
  const body = provider.doc.getText("body");
  body.insert(body.length, value);
}

function serverText(server: TestServer, documentId: string): string {
  const doc = server.docs.get(documentId);
  return doc ? text(doc) : "";
}

/** The stored `uncountedEdits` of a document (0 when absent). */
async function storedUncounted(setup: { databaseName: string; documentId: string }): Promise<number> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(setup.databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const record = await new Promise<{ uncountedEdits?: number } | undefined>((resolve, reject) => {
      const get = db.transaction("documents").objectStore("documents").get(setup.documentId);
      get.onsuccess = () => resolve(get.result);
      get.onerror = () => reject(get.error);
    });
    return record?.uncountedEdits ?? 0;
  } finally {
    db.close();
  }
}

async function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Adds to a document's stored `uncountedEdits`, as a closing tab would. */
async function addStoredUncounted(setup: { databaseName: string; documentId: string }, count: number): Promise<void> {
  const db = await openDatabase(setup.databaseName);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("documents", "readwrite");
      const store = tx.objectStore("documents");
      const get = store.get(setup.documentId);
      get.onsuccess = () => store.put({ ...get.result, uncountedEdits: (get.result.uncountedEdits ?? 0) + count });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function storedEditCount(setup: { databaseName: string; documentId: string }): Promise<number> {
  const db = await openDatabase(setup.databaseName);
  try {
    return await new Promise<number>((resolve, reject) => {
      const get = db.transaction("documents").objectStore("documents").get(setup.documentId);
      get.onsuccess = () => resolve(get.result.editCount);
      get.onerror = () => reject(get.error);
    });
  } finally {
    db.close();
  }
}

async function reopenLocally(setup: { databaseName: string; documentId: string }, extra: Partial<OfflineProviderOptions> = {}) {
  const provider = open({ ...setup, ...extra });
  await provider.whenLoaded;
  return provider;
}

describe("OfflineProvider", () => {
  it("opens from the local copy before the network answers", async () => {
    const setup = newSetup();
    const first = open(setup);
    await first.whenLoaded;
    type(first, "written earlier");
    await closeProvider(first);

    const port = await unusedPort();
    const second = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    await second.whenLoaded;
    expect(text(second.doc)).toBe("written earlier");
    expect(["connecting", "offline"]).toContain(second.status);
  });

  it("stores content the doc already had when the provider was attached", async () => {
    const setup = newSetup();
    const seeded = new Y.Doc();
    seeded.getText("body").insert(0, "from a template");
    const first = open({ ...setup, doc: seeded });
    await first.whenLoaded;
    await closeProvider(first);
    const reopened = await reopenLocally(setup);
    expect(text(reopened.doc)).toBe("from a template");
  });

  it("keeps edits made offline and converges with the server when it comes back", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const provider = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    await provider.whenLoaded;
    await waitFor(() => provider.isLeader && provider.status === "offline", "the provider to give up connecting");

    type(provider, "offline edit");
    await waitFor(() => provider.pendingChanges === 1, "one pending change");
    expect(provider.lastSyncedAt).toBeNull();

    // Meanwhile someone else edited on the server.
    const serverDoc = new Y.Doc();
    serverDoc.getText("other").insert(0, "server edit");
    const server = await serve({ port, docs: new Map([[setup.documentId, serverDoc]]) });

    await waitFor(() => provider.status === "synced", "synced");
    expect(serverText(server, setup.documentId)).toBe("offline edit");
    expect(provider.doc.getText("other").toString()).toBe("server edit");
    expect(provider.pendingChanges).toBe(0);
    expect(provider.lastSyncedAt).not.toBeNull();
  });

  it("keeps both tabs' offline edits, shares them live, and uses one connection", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const url = `ws://127.0.0.1:${port}`;
    const tabA = open({ ...setup, url });
    const tabB = open({ ...setup, url });
    await Promise.all([tabA.whenLoaded, tabB.whenLoaded]);
    await waitFor(() => Number(tabA.isLeader) + Number(tabB.isLeader) === 1, "one leader");

    type(tabA, "A");
    type(tabB, "B");
    await waitFor(() => text(tabA.doc).length === 2 && text(tabB.doc) === text(tabA.doc), "both tabs to see both edits");

    const server = await serve({ port });
    await waitFor(() => tabA.status === "synced" && tabB.status === "synced", "both tabs synced");
    expect(serverText(server, setup.documentId)).toBe(text(tabA.doc));
    expect(server.acceptedConnections).toBe(1);

    await closeProvider(tabA);
    await closeProvider(tabB);
    const reopened = await reopenLocally(setup);
    expect(text(reopened.doc)).toBe(text(server.docs.get(setup.documentId)!));
  });

  it("keeps both tabs' edits even without BroadcastChannel or Web Locks", async () => {
    const setup = newSetup();
    const platform = { BroadcastChannel: null, locks: null };
    const tabA = open({ ...setup, platform });
    const tabB = open({ ...setup, platform });
    await Promise.all([tabA.whenLoaded, tabB.whenLoaded]);
    type(tabA, "from A ");
    type(tabB, "from B");
    await closeProvider(tabA);
    await closeProvider(tabB);

    const reopened = await reopenLocally(setup);
    expect(text(reopened.doc)).toContain("from A ");
    expect(text(reopened.doc)).toContain("from B");
  });

  it("hands the connection to another tab when the leader closes", async () => {
    const setup = newSetup();
    const server = await serve();
    const tabA = open({ ...setup, url: server.url });
    await tabA.whenLoaded;
    await waitFor(() => tabA.status === "synced", "tab A synced");
    const tabB = open({ ...setup, url: server.url });
    await tabB.whenLoaded;
    await waitFor(() => tabB.status === "synced", "tab B to mirror the leader");
    expect(tabB.isLeader).toBe(false);

    await closeProvider(tabA);
    await waitFor(() => tabB.isLeader && tabB.status === "synced", "tab B to take over");
    type(tabB, "after handover");
    await waitFor(() => serverText(server, setup.documentId) === "after handover", "the edit to reach the server");
  });

  it("elects one leader with the heartbeat fallback when Web Locks are missing", async () => {
    const setup = newSetup();
    const tabA = open({ ...setup, platform: { locks: null } });
    const tabB = open({ ...setup, platform: { locks: null } });
    await Promise.all([tabA.whenLoaded, tabB.whenLoaded]);
    await waitFor(() => Number(tabA.isLeader) + Number(tabB.isLeader) === 1, "one leader");
    // Stays at one through several heartbeats.
    await new Promise((resolve) => setTimeout(resolve, fastTiming.leaderLeaseMs * 2));
    expect(Number(tabA.isLeader) + Number(tabB.isLeader)).toBe(1);

    const [leader, follower] = tabA.isLeader ? [tabA, tabB] : [tabB, tabA];
    await closeProvider(leader);
    await waitFor(() => follower.isLeader, "the other tab to take over");
  });

  it("resyncs after a server restart, including edits made while it was down", async () => {
    const setup = newSetup();
    const first = await serve();
    const provider = open({ ...setup, url: first.url });
    type(provider, "before ");
    await waitFor(() => provider.status === "synced", "synced");

    const persisted = first.docs;
    await stop(first);
    await waitFor(() => provider.status === "offline" || provider.status === "connecting", "disconnected");
    type(provider, "during");
    const second = await serve({ port: first.port, docs: persisted });
    await waitFor(() => provider.status === "synced", "synced again");
    expect(serverText(second, setup.documentId)).toBe("before during");
    // Only the edit made while the server was down was sent again, not "before".
    const resent = second.receivedUpdates.map((update) => Y.decodeUpdate(update).structs.length);
    expect(resent.reduce((sum, count) => sum + count, 0)).toBe(1);
  });

  it("re-sends confirmed edits a restarted server lost", async () => {
    const setup = newSetup();
    const first = await serve();
    const provider = open({ ...setup, url: first.url });
    type(provider, "kept ");
    await waitFor(() => provider.status === "synced", "synced");
    const olderState = Y.encodeStateAsUpdate(first.docs.get(setup.documentId)!);
    type(provider, "confirmed then lost");
    await waitFor(() => provider.status === "synced" && serverText(first, setup.documentId).length > 5, "second edit confirmed");

    // The server comes back from a backup taken before the second edit.
    await stop(first);
    const restored = new Y.Doc();
    Y.applyUpdate(restored, olderState);
    const second = await serve({ port: first.port, docs: new Map([[setup.documentId, restored]]) });
    await waitFor(() => serverText(second, setup.documentId) === "kept confirmed then lost", "the lost edit to be re-sent");
  });

  it("reconnects when the server stops answering", async () => {
    const setup = newSetup();
    const server = await serve();
    const provider = open({ ...setup, url: server.url });
    await waitFor(() => provider.status === "synced", "synced");
    server.isUnresponsive = true;
    type(provider, "x");
    await waitFor(() => server.acceptedConnections >= 2, "a new connection after the reply timeout");
    server.isUnresponsive = false;
    await waitFor(() => provider.status === "synced" && serverText(server, setup.documentId) === "x", "synced again");
  });

  it("goes offline and back with the browser's network events", async () => {
    const setup = newSetup();
    const server = await serve();
    const network = new EventTarget();
    const provider = open({ ...setup, url: server.url, platform: { network } });
    await waitFor(() => provider.status === "synced", "synced");

    network.dispatchEvent(new Event("offline"));
    expect(provider.status).toBe("offline");
    await waitFor(() => server.openConnections === 0, "the socket to close");
    type(provider, "on the train");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(provider.status).toBe("offline");
    expect(provider.pendingChanges).toBe(1);

    network.dispatchEvent(new Event("online"));
    await waitFor(() => provider.status === "synced", "synced again");
    expect(serverText(server, setup.documentId)).toBe("on the train");
  });

  it("asks for a token before every connection and sends it as a subprotocol, never in the URL", async () => {
    const setup = newSetup();
    const first = await serve();
    let issued = 0;
    const provider = open({ ...setup, url: first.url, token: async () => `token-${++issued}` });
    await waitFor(() => provider.status === "synced", "synced");
    await stop(first);
    const second = await serve({ port: first.port, docs: first.docs });
    await waitFor(() => provider.status === "synced" && second.tokens.length > 0, "reconnected");
    expect(first.tokens).toEqual(["token-1"]);
    expect(second.tokens.at(-1)).toBe(`token-${issued}`);
    expect(issued).toBeGreaterThanOrEqual(2);
    for (const url of [...first.requestUrls, ...second.requestUrls]) {
      expect(url).toBe(`/collab/${setup.documentId}`);
    }
  });

  it("closes and retries when the server selects another subprotocol, instead of hanging in connecting", async () => {
    const setup = newSetup();
    const server = await serve({ selectProtocol: (offered) => [...offered].find((p) => p.startsWith("molat.token.")) ?? false });
    const provider = open({ ...setup, url: server.url, token: "t" });
    await waitFor(() => server.acceptedConnections >= 2, "a second attempt");
    expect(provider.status).not.toBe("synced");
    expect(provider.error).toBeNull();
  });

  it("stops with invalid-token, without retrying, when the token can't be sent as a subprotocol", async () => {
    const setup = newSetup();
    const server = await serve();
    let issued = 0;
    const secret = "a+b/c= d";
    const provider = open({ ...setup, url: server.url, token: () => (issued++, secret) });
    await waitFor(() => provider.error?.code === "invalid-token", "invalid-token", 2_000);
    expect(provider.status).toBe("error");
    expect(provider.error?.message).not.toContain(secret);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(issued).toBe(1);
    expect(server.acceptedConnections).toBe(0);
  });

  it("stops with unauthorized when access is revoked and a fresh token is refused too", async () => {
    const setup = newSetup();
    let isRevoked = false;
    const server = await serve({ access: () => (isRevoked ? null : "edit") });
    let issued = 0;
    const provider = open({ ...setup, url: server.url, token: () => `token-${++issued}` });
    await waitFor(() => provider.status === "synced", "synced");
    isRevoked = true;
    server.closeConnections(4401, "authorization revoked");
    await waitFor(() => provider.error?.code === "unauthorized", "unauthorized");
    expect(provider.status).toBe("error");
    // One refresh-and-retry, then nothing more. (Node's WebSocket may repeat a refused upgrade request
    // itself, so count the tokens the provider asked for, not the requests the server saw.)
    const attempts = server.tokens.length;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(server.tokens.length).toBe(attempts);
    expect(issued).toBe(2);
    // Edits stay local and pending.
    type(provider, "kept");
    expect(provider.pendingChanges).toBe(1);
  });

  it("stops with unauthorized when the retried connection is revoked as well", async () => {
    const setup = newSetup();
    const server = await serve();
    let issued = 0;
    const provider = open({ ...setup, url: server.url, token: () => `token-${++issued}` });
    await waitFor(() => provider.status === "synced", "synced");
    server.closeConnections(4401, "authorization revoked");
    await waitFor(() => server.acceptedConnections === 2 && provider.status === "synced", "the one retry");
    server.closeConnections(4401, "authorization revoked");
    await waitFor(() => provider.error?.code === "unauthorized", "unauthorized");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.acceptedConnections).toBe(2);
  });

  it("reconnects at once with a fresh token after the server closes with 4401", async () => {
    const setup = newSetup();
    const server = await serve({ closeFirstConnectionWith: 4401 });
    let issued = 0;
    // A long first retry delay: only the immediate 4401 retry can reconnect within the test's wait.
    const provider = open({
      ...setup,
      url: server.url,
      token: () => `token-${++issued}`,
      timing: { ...fastTiming, initialRetryDelayMs: 60_000, maxRetryDelayMs: 60_000, authorizationRetryWindowMs: 100 },
    });
    await waitFor(() => provider.status === "synced", "synced on the second connection", 2_000);
    expect(server.tokens).toEqual(["token-1", "token-2"]);
    expect(server.acceptedConnections).toBe(2);
    // An expiry much later (past the retry window), after a good session, gets its own refresh-and-retry.
    await new Promise((resolve) => setTimeout(resolve, 150));
    server.closeConnections(4401, "authorization expired");
    await waitFor(() => server.acceptedConnections === 3 && provider.status === "synced", "reconnected again", 2_000);
    expect(provider.error).toBeNull();
  });

  it("counts an edit made while a tab takes over the connection, on top of the previous leader's count", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const url = `ws://127.0.0.1:${port}`;
    const tabA = open({ ...setup, url });
    await tabA.whenLoaded;
    await waitFor(() => tabA.isLeader, "tab A leads");
    const tabB = open({ ...setup, url });
    await tabB.whenLoaded;
    type(tabA, "1");
    type(tabA, "2");
    await waitFor(() => tabB.pendingChanges === 2, "tab B mirrors two pending changes");

    const handover = closeProvider(tabA);
    while (!tabB.isLeader) await new Promise((resolve) => setImmediate(resolve));
    type(tabB, "3"); // during the takeover
    await handover;
    await waitFor(() => tabB.status === "offline", "tab B set up as leader");
    expect(tabB.pendingChanges).toBe(3);
  });

  it("elects a leader over the channel when Web Locks refuse the request", async () => {
    const setup = newSetup();
    const locks = {
      request: () => Promise.reject(new DOMException("opaque origin", "SecurityError")),
      query: async () => ({ held: [], pending: [] }),
    } as unknown as LockManager;
    const tabA = open({ ...setup, platform: { locks } });
    const tabB = open({ ...setup, platform: { locks } });
    await Promise.all([tabA.whenLoaded, tabB.whenLoaded]);
    await waitFor(() => Number(tabA.isLeader) + Number(tabB.isLeader) === 1, "one leader");
  });

  it("connects when the network returns to a tab that became leader while offline", async () => {
    const setup = newSetup();
    const server = await serve();
    const network = new EventTarget();
    let isOnline = false;
    const provider = open({ ...setup, url: server.url, platform: { network, isOnline: () => isOnline } });
    await provider.whenLoaded;
    await waitFor(() => provider.isLeader && provider.status === "offline", "leading, offline");
    type(provider, "written on the plane");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.acceptedConnections).toBe(0);

    isOnline = true;
    network.dispatchEvent(new Event("online"));
    await waitFor(() => provider.status === "synced", "synced after landing");
    expect(serverText(server, setup.documentId)).toBe("written on the plane");
  });

  it("keeps an edit another tab only broadcast, even if that tab never stored it", async () => {
    const setup = newSetup();
    // Tab A can't write (its write never commits); tab B only hears the edit over the channel.
    const tabA = open({ ...setup, platform: { indexedDB: null } });
    const tabB = open(setup);
    await Promise.all([tabA.whenLoaded, tabB.whenLoaded]);
    type(tabA, "from A");
    await waitFor(() => text(tabB.doc) === "from A", "tab B to receive the edit");
    await closeProvider(tabA);
    await closeProvider(tabB);
    const reopened = await reopenLocally(setup);
    expect(text(reopened.doc)).toBe("from A");
  });

  it("sends edits typed before the server joins as one update, not one message each", async () => {
    const setup = newSetup();
    const server = await serve({ joinDelayMs: 300 });
    const provider = open({ ...setup, url: server.url });
    await waitFor(() => server.acceptedConnections === 1 && provider.status === "syncing", "the socket open, not yet joined");
    for (let i = 0; i < 300; i++) type(provider, "x");
    await waitFor(() => provider.status === "synced", "synced");
    expect(server.tooManyMessagesCloses).toBe(0);
    expect(server.acceptedConnections).toBe(1);
    expect(serverText(server, setup.documentId)).toBe("x".repeat(300));
  });

  it("stops writing a local copy another tab cleared, so the next open with the key works", async () => {
    const setup = newSetup();
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const provider = open({ ...setup, encryptionKey: key });
    await provider.whenLoaded;
    type(provider, "before sign-out");
    await new Promise((resolve) => setTimeout(resolve, 50));

    // A local-only document's edits are never confirmed by a server, so clearing it needs force.
    await clearLocalCopy({ documentId: setup.documentId }, { databaseName: setup.databaseName, force: true });
    await waitFor(() => provider.error?.code === "local-copy-cleared", "the provider to hear about the clear");
    type(provider, "after sign-out");
    await closeProvider(provider);

    const reopened = await reopenLocally(setup, { encryptionKey: key });
    expect(reopened.error).toBeNull();
    expect(text(reopened.doc)).toBe("");
  });

  it("leaves no timer behind after destroy", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const setup = newSetup();
      const provider = open({ ...setup, platform: { BroadcastChannel: null, locks: null } });
      await provider.whenLoaded;
      type(provider, "a");
      type(provider, "b");
      await closeProvider(provider);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a follower every pending edit while offline, its own included", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const url = `ws://127.0.0.1:${port}`;
    // The host reports no network, so the connection is paused and its state stays still.
    const platform = { isOnline: () => false };
    const leader = open({ ...setup, url, platform });
    await leader.whenLoaded;
    await waitFor(() => leader.isLeader && leader.status === "offline", "leader set up");
    const follower = open({ ...setup, url, platform });
    await follower.whenLoaded;
    for (let i = 0; i < 5; i++) type(follower, "f");
    type(leader, "L");
    await waitFor(() => leader.pendingChanges === 6, "the leader to count 6");
    await waitFor(() => follower.pendingChanges === 6, "the follower to show 6", 1_000);
    expect(follower.status).toBe("offline");
  });

  it("never shows a follower synced before the server has its edit", async () => {
    const setup = newSetup();
    const server = await serve();
    const leader = open({ ...setup, url: server.url });
    await waitFor(() => leader.isLeader && leader.status === "synced", "leader synced");
    const follower = open({ ...setup, url: server.url });
    await waitFor(() => follower.status === "synced", "follower synced");
    const seen: string[] = [];
    follower.onChange(() => seen.push(`${follower.status}/${follower.pendingChanges}`));
    type(follower, "typed in the follower");
    expect(follower.pendingChanges).toBe(1);
    expect(follower.status).toBe("syncing");
    await waitFor(() => serverText(server, setup.documentId) === "typed in the follower", "the server to have it");
    await waitFor(() => follower.status === "synced" && follower.pendingChanges === 0, "the follower synced");
    // Between the edit and the server's confirmation, the follower never claimed to be synced.
    const firstSynced = seen.indexOf("synced/0");
    expect(seen.slice(0, firstSynced).every((entry) => !entry.startsWith("synced"))).toBe(true);
  });

  it("clears a follower's pending count after the leader hands over to a tab that opened later", async () => {
    const setup = newSetup();
    const server = await serve();
    const first = open({ ...setup, url: server.url });
    await waitFor(() => first.isLeader && first.status === "synced", "first tab leads");
    // This follower never gets the lock, so the connection passes to the third tab.
    const neverGranted = { request: () => new Promise(() => {}) } as unknown as LockManager;
    const follower = open({ ...setup, url: server.url, platform: { locks: neverGranted } });
    await waitFor(() => follower.status === "synced", "follower synced");
    type(follower, "typed before the third tab opened");
    await waitFor(() => follower.status === "synced" && follower.pendingChanges === 0, "follower synced again");
    // A third tab gets the follower's edit through the open handshake, then takes over the connection.
    const third = open({ ...setup, url: server.url });
    await waitFor(() => text(third.doc) === "typed before the third tab opened", "the third tab to load the edit");
    await closeProvider(first);
    await waitFor(() => third.isLeader && third.status === "synced", "the third tab leads");
    await waitFor(() => follower.status === "synced" && follower.pendingChanges === 0, "the follower to stay synced", 2_000);
  });

  it("lets sign-out clear the copy right after typing: destroy waits for the server to confirm", async () => {
    const setup = newSetup();
    const server = await serve();
    const provider = open({ ...setup, url: server.url, timing: { ...fastTiming, confirmDelayMs: 100 } });
    await waitFor(() => provider.status === "synced", "synced");
    type(provider, "last words");
    await new Promise((resolve) => setTimeout(resolve, 1));
    await closeProvider(provider);
    expect(serverText(server, setup.documentId)).toBe("last words");
    await clearLocalCopy("all", { databaseName: setup.databaseName });
  });

  it("keeps counting and sending a follower's edits while the leader waits to close", async () => {
    const setup = newSetup();
    const server = await serve();
    const timing = { ...fastTiming, confirmDelayMs: 100 };
    const leader = open({ ...setup, url: server.url, timing });
    await waitFor(() => leader.isLeader && leader.status === "synced", "leader synced");
    const neverGranted = { request: () => new Promise(() => {}) } as unknown as LockManager;
    const follower = open({ ...setup, url: server.url, timing, platform: { locks: neverGranted } });
    await waitFor(() => follower.status === "synced", "follower synced");
    type(leader, "A");
    const leaderClosed = leader.destroy();
    type(follower, "B-edit");
    await follower.destroy();
    await leaderClosed;
    const outcome = await clearLocalCopy("all", { databaseName: setup.databaseName }).then(
      () => "cleared",
      (error: { code?: string }) => error.code,
    );
    // Whatever happens, a clear that succeeds never loses an edit the server lacks.
    // The two edits are concurrent inserts at the start, so Yjs orders them by client id: either order.
    expect(["AB-edit", "B-editA"]).toContain(serverText(server, setup.documentId));
    // The leader sends an edit made during its close but doesn't wait for it (a tab that keeps writing
    // can't hold up a close), so it may still be stored as pending: the clear may refuse, never lose it.
    expect(["cleared", "pending-changes"]).toContain(outcome);
  });

  it("lets a follower sign out right after typing: its destroy waits for the leader's confirmation", async () => {
    const setup = newSetup();
    const server = await serve();
    const timing = { ...fastTiming, confirmDelayMs: 100 };
    const leader = open({ ...setup, url: server.url, timing });
    await waitFor(() => leader.isLeader && leader.status === "synced", "leader synced");
    const follower = open({ ...setup, url: server.url, timing });
    await waitFor(() => follower.status === "synced", "follower synced");
    type(follower, "from the follower");
    await follower.destroy();
    expect(serverText(server, setup.documentId)).toBe("from the follower");
    expect(leader.pendingChanges).toBe(0);
  });

  it("stores a closing follower's unreported edits even when a leader has already stopped listening", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const url = `ws://127.0.0.1:${port}`;
    const platform = { isOnline: () => false };
    const leader = open({ ...setup, url, platform });
    await waitFor(() => leader.isLeader && leader.status === "offline", "offline leader");
    const neverGranted = { request: () => new Promise(() => {}) } as unknown as LockManager;
    const follower = open({ ...setup, url, platform: { ...platform, locks: neverGranted } });
    await waitFor(() => follower.status === "offline", "follower heard the leader");
    const leaderClosed = leader.destroy();
    type(follower, "only on this device");
    await follower.destroy();
    await leaderClosed;
    await expect(clearLocalCopy("all", { databaseName: setup.databaseName, pendingQueryMs: 0 })).rejects.toMatchObject({
      code: "pending-changes",
    });
    const reopened = open({ ...setup, url, platform });
    await waitFor(() => reopened.isLeader && reopened.status === "offline", "reopened");
    await waitFor(() => reopened.pendingChanges === 1, "the edit counted as pending", 1_000);
    expect(text(reopened.doc)).toBe("only on this device");
  });

  it("never counts an older build's stored edits as confirmed before the server has them", async () => {
    const setup = newSetup();
    const server = await serve();
    const leader = open({ ...setup, url: server.url });
    await waitFor(() => leader.isLeader && leader.status === "synced", "the new build leads, synced");
    // A tab of the previous build, following the same lock: it posts its edit without a version and
    // stores it, then closes without any leader reporting it applied, so it records it as uncounted.
    const older = new Y.Doc();
    older.getText("body").insert(0, "older build");
    const update = Y.encodeStateAsUpdate(older);
    const channel = new BroadcastChannel(`molat-offline/${setup.databaseName}/${setup.documentId}`);
    channel.postMessage({ type: "update", update, isEdit: true, from: "older-tab", editNumber: 1 });
    channel.close();
    const { LocalStore } = await import("../src/local-store.ts");
    const olderStore = await LocalStore.open(setup.documentId, { indexedDB, databaseName: setup.databaseName, encryptionKey: null });
    await olderStore.append(update);
    await olderStore.addUncountedEdits(1);
    olderStore.close();
    // The leader's next save folds that edit into its count and has the server confirm it.
    type(leader, "!");
    await waitFor(async () => (await storedUncounted(setup)) === 0, "the fold");
    await waitFor(() => leader.status === "synced", "synced again");
    expect(serverText(server, setup.documentId)).toContain("older build");
  });

  it("counts edits another tab only stored as confirmed only once the server has them", async () => {
    const setup = newSetup();
    const server = await serve();
    const leader = open({ ...setup, url: server.url });
    await waitFor(() => leader.isLeader && leader.status === "synced", "leads, synced");
    // A tab that stored an edit and closed before its broadcast reached the leader.
    const other = new Y.Doc();
    other.getText("body").insert(0, "stored only");
    const { LocalStore } = await import("../src/local-store.ts");
    const store = await LocalStore.open(setup.documentId, { indexedDB, databaseName: setup.databaseName, encryptionKey: null });
    await store.append(Y.encodeStateAsUpdate(other));
    await store.addUncountedEdits(1);
    store.close();
    type(leader, "!");
    await waitFor(async () => (await storedUncounted(setup)) === 0, "the fold");
    await waitFor(() => leader.status === "synced", "synced again");
    expect(serverText(server, setup.documentId)).toContain("stored only");
    expect(text(leader.doc)).toContain("stored only");
  });

  it("keeps its edit count a safe integer however many edits it folds in", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const leader = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    await leader.whenLoaded;
    await waitFor(() => leader.isLeader, "leads");
    type(leader, "a");
    await waitFor(() => leader.pendingChanges === 1, "one pending change");
    // Another writer stored the most uncounted edits the store allows.
    const other = new Y.Doc();
    other.getText("other").insert(0, "stored only");
    const { LocalStore } = await import("../src/local-store.ts");
    const store = await LocalStore.open(setup.documentId, { indexedDB, databaseName: setup.databaseName, encryptionKey: null });
    await store.append(Y.encodeStateAsUpdate(other));
    await store.addUncountedEdits(Number.MAX_SAFE_INTEGER);
    store.close();
    type(leader, "b");
    await waitFor(async () => (await storedUncounted(setup)) === 0, "the fold");
    await waitFor(() => leader.doc.getText("other").toString() === "stored only", "the stored edit applied");
    await waitFor(() => leader.pendingChanges >= Number.MAX_SAFE_INTEGER - 1, "the folded edits counted");
    type(leader, "c");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(Number.isSafeInteger(leader.pendingChanges)).toBe(true);
  });

  it("keeps folded edits pending while it reads their stored bytes", async () => {
    const setup = newSetup();
    const server = await serve();
    const leader = open({ ...setup, url: server.url });
    await waitFor(() => leader.isLeader && leader.status === "synced", "leads, synced");
    const other = new Y.Doc();
    other.getText("body").insert(0, "stored only");
    const { LocalStore } = await import("../src/local-store.ts");
    const store = await LocalStore.open(setup.documentId, { indexedDB, databaseName: setup.databaseName, encryptionKey: null });
    await store.append(Y.encodeStateAsUpdate(other));
    await store.addUncountedEdits(1);
    store.close();
    // Hold the read that follows the fold.
    const prototype = LocalStore.prototype;
    const original = prototype.loadUpdates;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    prototype.loadUpdates = async function (this: typeof prototype) {
      await gate;
      return original.call(this);
    };
    restorers.push(() => {
      prototype.loadUpdates = original;
      release();
    });
    type(leader, "!");
    await waitFor(async () => (await storedUncounted(setup)) === 0, "the fold");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(leader.status).toBe("syncing");
    expect(leader.pendingChanges).toBeGreaterThanOrEqual(1);
    release();
    await waitFor(() => leader.status === "synced", "synced");
    expect(serverText(server, setup.documentId)).toContain("stored only");
  });

  it("still keeps another leader's pending edits when that leader saved during a fold's read", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const leader = open({ ...setup, url: `ws://127.0.0.1:${port}`, platform: { isOnline: () => false } });
    await waitFor(() => leader.isLeader && leader.status === "offline", "leads");
    type(leader, "1");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const { LocalStore } = await import("../src/local-store.ts");
    const other = new Y.Doc();
    other.getText("body").insert(0, "stored only");
    const store = await LocalStore.open(setup.documentId, { indexedDB, databaseName: setup.databaseName, encryptionKey: null });
    await store.append(Y.encodeStateAsUpdate(other));
    await store.addUncountedEdits(1);
    // A second leader (the heartbeat fallback allows a moment of two) saves 10 unconfirmed edits just before
    // the first one reads the stored updates for its fold.
    const prototype = LocalStore.prototype;
    const original = prototype.loadUpdates;
    let isFirstCall = true;
    prototype.loadUpdates = async function (this: typeof prototype) {
      if (isFirstCall) {
        isFirstCall = false;
        await store.readProgress();
        await store.saveProgress({ editCount: 100, confirmedCount: 90, lastSyncedAt: null });
      }
      return original.call(this);
    };
    restorers.push(() => {
      prototype.loadUpdates = original;
    });
    type(leader, "2");
    await waitFor(async () => (await storedUncounted(setup)) === 0 && !isFirstCall, "the fold");
    await new Promise((resolve) => setTimeout(resolve, 100));
    type(leader, "3");
    await new Promise((resolve) => setTimeout(resolve, 150));
    store.close();
    const db = await openDatabase(setup.databaseName);
    const record = await new Promise<{ editCount: number; confirmedCount: number }>((resolve) => {
      const get = db.transaction("documents").objectStore("documents").get(setup.documentId);
      get.onsuccess = () => resolve(get.result);
    });
    db.close();
    expect(record.editCount - record.confirmedCount).toBeGreaterThanOrEqual(10);
  });

  it("reads tab messages of older and newer builds, and ignores what it can't read", async () => {
    const setup = newSetup();
    const provider = open(setup);
    await provider.whenLoaded;
    const channel = new BroadcastChannel(`molat-offline/${setup.databaseName}/${setup.documentId}`);
    const edit = (value: string) => {
      const other = new Y.Doc();
      other.getText("body").insert(0, value);
      return Y.encodeStateAsUpdate(other);
    };
    channel.postMessage({ type: "update", update: edit("older build"), isEdit: true });
    channel.postMessage({ type: "update", update: edit("newer build"), isEdit: true, version: 99, addedLater: true });
    channel.postMessage({ type: "a-later-message", update: edit("unknown message"), version: 99 });
    channel.postMessage({ type: "update", update: edit("odd version"), isEdit: true, version: "2" });
    await waitFor(() => text(provider.doc).includes("older build"), "the version 0 edit");
    await waitFor(() => text(provider.doc).includes("newer build"), "the newer edit");
    await new Promise((resolve) => setTimeout(resolve, 50));
    channel.close();
    expect(text(provider.doc)).not.toContain("unknown message");
    expect(text(provider.doc)).not.toContain("odd version");
  });

  it("follows an older build's leader, whose state has no read-only flag", async () => {
    const setup = newSetup();
    const neverGranted = { request: () => new Promise(() => {}) } as unknown as LockManager;
    const follower = open({ ...setup, url: "ws://127.0.0.1:1", platform: { locks: neverGranted } });
    await follower.whenLoaded;
    const channel = new BroadcastChannel(`molat-offline/${setup.databaseName}/${setup.documentId}`);
    channel.postMessage({
      type: "sync-state",
      state: { connection: "open", pendingChanges: 0, lastSyncedAt: 1, editCount: 0, confirmedCount: 0, appliedEdits: [] },
    });
    await waitFor(() => follower.status === "synced", "the follower to take the older leader's state");
    channel.close();
    expect(follower.error).toBeNull();
  });

  it("re-reads the stored counts when a takeover's reload fails, instead of saving stale ones", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const url = `ws://127.0.0.1:${port}`;
    const platform = { isOnline: () => false };
    const first = open({ ...setup, url, platform });
    await waitFor(() => first.isLeader && first.status === "offline", "first leads");
    // A second tab loads now (0 edits stored), then waits behind the first.
    const second = open({ ...setup, url, platform });
    await second.whenLoaded;
    type(first, "1");
    type(first, "2");
    await waitFor(() => second.pendingChanges === 2, "the follower to see 2");
    const { LocalStore } = await import("../src/local-store.ts");
    const prototype = LocalStore.prototype;
    const original = prototype.load;
    prototype.load = () => Promise.reject(new Error("the reload failed"));
    restorers.push(() => {
      prototype.load = original;
    });
    await closeProvider(first);
    await waitFor(() => second.isLeader && second.status === "offline", "the second tab leads");
    prototype.load = original;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(second.pendingChanges).toBe(2);
    await closeProvider(second);
    const reopened = open({ ...setup, url, platform });
    await waitFor(() => reopened.isLeader && reopened.status === "offline", "reopened");
    expect(reopened.pendingChanges).toBe(2);
  });

  it("never leaves the stored count lower than a fold made it, however saves queue up", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const url = `ws://127.0.0.1:${port}`;
    const platform = { isOnline: () => false };
    const leader = open({ ...setup, url, platform });
    await waitFor(() => leader.isLeader && leader.status === "offline", "leads");
    type(leader, "1");
    await new Promise((resolve) => setTimeout(resolve, 100));
    // A closing tab stores 2 uncounted edits; two saves are then queued back to back.
    await addStoredUncounted(setup, 2);
    const save = (leader as unknown as { saveProgress(): Promise<void> }).saveProgress.bind(leader);
    await Promise.all([save(), save()]);
    expect(await storedEditCount(setup)).toBe(3);
    expect(leader.pendingChanges).toBe(3);
  });

  it("counts edits another tab stored as uncounted from the moment a new leader takes over", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const url = `ws://127.0.0.1:${port}`;
    // A tab that never leads and never hears a leader: closing stores its edits as uncounted.
    const neverGranted = { request: () => new Promise(() => {}) } as unknown as LockManager;
    const lone = open({ ...setup, url, platform: { locks: neverGranted } });
    await lone.whenLoaded;
    type(lone, "1");
    type(lone, "2");
    type(lone, "3");
    await closeProvider(lone);

    // Hold the new leader's first save, so the takeover window stays open.
    const { LocalStore } = await import("../src/local-store.ts");
    const prototype = LocalStore.prototype;
    const original = prototype.saveProgress;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    prototype.saveProgress = async function (this: typeof prototype, progress) {
      await gate;
      return original.call(this, progress);
    };
    restorers.push(() => {
      prototype.saveProgress = original;
      release();
    });
    const leader = open({ ...setup, url, platform: { isOnline: () => false } });
    await leader.whenLoaded;
    await waitFor(() => leader.isLeader && leader.status === "offline", "leader");
    expect(leader.pendingChanges).toBe(3);
    // The answer to clearLocalCopy's question is right too.
    await expect(clearLocalCopy("all", { databaseName: setup.databaseName })).rejects.toMatchObject({ code: "pending-changes" });
    // Once the save folds them in, they are counted once, not twice.
    release();
    await waitFor(async () => (await storedUncounted(setup)) === 0, "the fold");
    expect(leader.pendingChanges).toBe(3);
  });

  it("waits only for the edits counted when the leader's close starts", async () => {
    const setup = newSetup();
    const server = await serve();
    const timing = { ...fastTiming, confirmDelayMs: 50, replyTimeoutMs: 3_000 };
    const leader = open({ ...setup, url: server.url, timing });
    await waitFor(() => leader.isLeader && leader.status === "synced", "leader synced");
    type(leader, "L");
    // Something keeps writing: each confirmation is followed at once by another edit.
    let isClosing = false;
    let isTyping = false;
    let extra = 0;
    leader.onChange(() => {
      if (!isClosing || isTyping || extra >= 5_000) return;
      extra += 1;
      isTyping = true;
      type(leader, ".");
      isTyping = false;
    });
    isClosing = true;
    const started = Date.now();
    await leader.destroy();
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(serverText(server, setup.documentId)).toContain("L");
  });

  it("waits only for the follower's own edits from when its close starts", async () => {
    const setup = newSetup();
    const server = await serve();
    const timing = { ...fastTiming, confirmDelayMs: 50, replyTimeoutMs: 3_000 };
    const leader = open({ ...setup, url: server.url, timing });
    await waitFor(() => leader.isLeader && leader.status === "synced", "leader synced");
    const neverGranted = { request: () => new Promise(() => {}) } as unknown as LockManager;
    const follower = open({ ...setup, url: server.url, timing, platform: { locks: neverGranted } });
    await waitFor(() => follower.status === "synced", "follower synced");
    type(follower, "F");
    let isClosing = false;
    let isTyping = false;
    let extra = 0;
    follower.onChange(() => {
      if (!isClosing || isTyping || extra >= 5_000) return;
      extra += 1;
      isTyping = true;
      type(follower, ".");
      isTyping = false;
    });
    isClosing = true;
    const started = Date.now();
    await follower.destroy();
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(serverText(server, setup.documentId)).toContain("F");
  });

  it("closes a follower at once once the leader has closed, keeping its edits counted", async () => {
    const setup = newSetup();
    const server = await serve();
    const timing = { ...fastTiming, replyTimeoutMs: 3_000 };
    const leader = open({ ...setup, url: server.url, timing });
    await waitFor(() => leader.isLeader && leader.status === "synced", "leader synced");
    const neverGranted = { request: () => new Promise(() => {}) } as unknown as LockManager;
    const follower = open({ ...setup, url: server.url, timing, platform: { locks: neverGranted } });
    await waitFor(() => follower.status === "synced", "follower synced");
    await leader.destroy();
    type(follower, "after the leader left");
    const started = Date.now();
    await follower.destroy();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await storedUncounted(setup)).toBe(1);
  });

  it("makes a second destroy call wait as long as the first", async () => {
    const setup = newSetup();
    const server = await serve();
    const provider = open({ ...setup, url: server.url, timing: { ...fastTiming, confirmDelayMs: 100 } });
    await waitFor(() => provider.status === "synced", "synced");
    type(provider, "last words");
    await new Promise((resolve) => setTimeout(resolve, 1));
    // Say, the app's sign-out and an unload handler both close it; the one awaited second must not return early.
    void provider.destroy();
    await provider.destroy();
    await clearLocalCopy("all", { databaseName: setup.databaseName, pendingQueryMs: 0 });
  });

  it("closes at once when offline, and the refusal names the documents with unconfirmed edits", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const provider = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    await waitFor(() => provider.isLeader && provider.status === "offline", "offline leader");
    type(provider, "kept for later");
    const started = Date.now();
    await closeProvider(provider);
    expect(Date.now() - started).toBeLessThan(fastTiming.replyTimeoutMs);
    await expect(clearLocalCopy("all", { databaseName: setup.databaseName })).rejects.toMatchObject({
      code: "pending-changes",
      documentIds: [setup.documentId],
    });
  });

  it("refuses to clear a local copy with unconfirmed edits unless forced", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const provider = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    await provider.whenLoaded;
    await waitFor(() => provider.isLeader, "leader");
    type(provider, "not on the server yet");
    await waitFor(() => provider.pendingChanges === 1, "one pending change");

    await expect(clearLocalCopy("all", { databaseName: setup.databaseName })).rejects.toMatchObject({ code: "pending-changes" });
    expect(provider.error).toBeNull();
    // Closed tabs count too: the stored progress still says one edit is unconfirmed.
    await closeProvider(provider);
    await expect(clearLocalCopy({ documentId: setup.documentId }, { databaseName: setup.databaseName })).rejects.toMatchObject({
      code: "pending-changes",
    });
    await clearLocalCopy({ documentId: setup.documentId }, { databaseName: setup.databaseName, force: true });
    const reopened = await reopenLocally(setup);
    expect(text(reopened.doc)).toBe("");
  });

  it("backs off after 4429 from a floor that grows, even when each connection synced first", async () => {
    const setup = newSetup();
    const syncedAt: number[] = [];
    const server = await serve({
      afterSync: (close) => {
        syncedAt.push(Date.now());
        if (syncedAt.length <= 3) close(4429, "too many messages");
      },
    });
    const floor = 200;
    const provider = open({ ...setup, url: server.url, timing: { ...fastTiming, rateLimitDelayMs: floor, maxRetryDelayMs: 5_000 } });
    await waitFor(() => syncedAt.length === 4, "four connections", 8_000);
    const gaps = syncedAt.slice(1).map((at, index) => at - syncedAt[index]!);
    expect(gaps[0]).toBeGreaterThanOrEqual(floor);
    // The third 4429 in a row waits at least twice the floor: syncing in between didn't reset it.
    expect(gaps[2]).toBeGreaterThanOrEqual(2 * floor);
    await waitFor(() => provider.status === "synced", "synced");
  });

  it("honours a retry-after hint in a 4429 close reason", async () => {
    const setup = newSetup();
    const syncedAt: number[] = [];
    const server = await serve({
      afterSync: (close) => {
        syncedAt.push(Date.now());
        if (syncedAt.length === 1) close(4429, "too many connections; retry-after=0.6");
      },
    });
    open({ ...setup, url: server.url, timing: { ...fastTiming, rateLimitDelayMs: 50 } });
    await waitFor(() => syncedAt.length === 2, "the retry", 3_000);
    expect(syncedAt[1]! - syncedAt[0]!).toBeGreaterThanOrEqual(600);
  });

  it("keeps a 4429 wait when the network or the page comes back meanwhile", async () => {
    const setup = newSetup();
    const syncedAt: number[] = [];
    const server = await serve({
      afterSync: (close) => {
        syncedAt.push(Date.now());
        if (syncedAt.length === 1) close(4429, "too many messages; retry-after=0.8");
      },
    });
    const network = new EventTarget();
    let isOnline = true;
    open({ ...setup, url: server.url, platform: { network, isOnline: () => isOnline } });
    await waitFor(() => syncedAt.length === 1, "the first sync");
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Waiting: the network comes back (resume while waiting)...
    network.dispatchEvent(new Event("online"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // ...then drops and returns (resume after a pause cleared the timer).
    isOnline = false;
    network.dispatchEvent(new Event("offline"));
    isOnline = true;
    network.dispatchEvent(new Event("online"));
    await waitFor(() => syncedAt.length === 2, "the retry", 3_000);
    expect(syncedAt[1]! - syncedAt[0]!).toBeGreaterThanOrEqual(800);
  });

  it("stops on 4413, keeps the edits locally, and reconnects when asked from any tab", async () => {
    const setup = newSetup();
    let isTooLarge = true;
    const server = await serve({
      onWrite: (update) => (isTooLarge && Y.decodeUpdate(update).structs.length > 0 ? { code: 4413, reason: "document too large" } : null),
    });
    const leader = open({ ...setup, url: server.url });
    await waitFor(() => leader.isLeader && leader.status === "synced", "leader synced");
    const follower = open({ ...setup, url: server.url });
    await waitFor(() => follower.status === "synced", "follower synced");
    type(leader, "a very large paste");
    await waitFor(() => leader.error?.code === "document-too-large", "too large");
    await waitFor(() => follower.error?.code === "document-too-large", "the follower to know");
    const connections = server.acceptedConnections;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.acceptedConnections).toBe(connections);
    expect(leader.pendingChanges).toBe(1);
    expect(serverText(server, setup.documentId)).toBe("");

    // Room was made elsewhere: any tab may ask to try again.
    isTooLarge = false;
    follower.reconnect();
    await waitFor(() => leader.status === "synced" && follower.status === "synced", "synced again");
    expect(serverText(server, setup.documentId)).toBe("a very large paste");
  });

  it("stays too-large when the network drops and returns, until asked to reconnect", async () => {
    const setup = newSetup();
    const server = await serve({
      onWrite: (update) => (Y.decodeUpdate(update).structs.length > 0 ? { code: 4413, reason: "document too large" } : null),
    });
    const network = new EventTarget();
    let isOnline = true;
    const provider = open({ ...setup, url: server.url, platform: { network, isOnline: () => isOnline } });
    await waitFor(() => provider.status === "synced", "synced");
    type(provider, "a very large paste");
    await waitFor(() => provider.error?.code === "document-too-large", "too large");
    const connections = server.acceptedConnections;
    isOnline = false;
    network.dispatchEvent(new Event("offline"));
    isOnline = true;
    network.dispatchEvent(new Event("online"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.acceptedConnections).toBe(connections);
    expect(provider.error?.code).toBe("document-too-large");
  });

  it("stops on 1009 (a message over the server's limit) instead of resending it forever", async () => {
    const setup = newSetup();
    const server = await serve({
      onWrite: (update) => (Y.decodeUpdate(update).structs.length > 0 ? { code: 1009, reason: "message too big" } : null),
    });
    const provider = open({ ...setup, url: server.url });
    await waitFor(() => provider.status === "synced", "synced");
    type(provider, "a step 2 over the limit");
    await waitFor(() => provider.error?.code === "document-too-large", "too large");
    const connections = server.acceptedConnections;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.acceptedConnections).toBe(connections);
    expect(provider.pendingChanges).toBe(1);
  });

  it("sends a large edit in messages of at most 512 KiB, live and after being offline", async () => {
    const setup = newSetup();
    const sizes: number[] = [];
    const server = await serve({
      onWrite: (update) => {
        sizes.push(update.byteLength);
        return null;
      },
    });
    const network = new EventTarget();
    let isOnline = true;
    const provider = open({ ...setup, url: server.url, platform: { network, isOnline: () => isOnline } });
    await waitFor(() => provider.status === "synced", "synced");
    const paste = (from: number) =>
      provider.doc.transact(() => {
        for (let i = from; i < from + 15_000; i++) provider.doc.getMap("lines").set(`line-${i}`, "some text for the line");
      });
    paste(0);
    await waitFor(() => provider.pendingChanges === 0, "the large edit to be saved");
    isOnline = false;
    network.dispatchEvent(new Event("offline"));
    paste(15_000);
    isOnline = true;
    network.dispatchEvent(new Event("online"));
    await waitFor(() => provider.status === "synced" && provider.pendingChanges === 0, "synced again");
    expect(Math.max(...sizes)).toBeLessThanOrEqual(512 * 1024);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(1024 * 1024);
    expect(provider.error).toBeNull();
  });

  it("backs off after 4529 as after 4429", async () => {
    const setup = newSetup();
    const syncedAt: number[] = [];
    const server = await serve({
      afterSync: (close) => {
        syncedAt.push(Date.now());
        if (syncedAt.length === 1) close(4529, "too many messages");
      },
    });
    const floor = 400;
    open({ ...setup, url: server.url, timing: { ...fastTiming, rateLimitDelayMs: floor } });
    await waitFor(() => syncedAt.length === 2, "the retry", 3_000);
    expect(syncedAt[1]! - syncedAt[0]!).toBeGreaterThanOrEqual(floor);
  });

  it("stops on a 44xx close it has no rule for, and retries a 45xx one", async () => {
    const setup = newSetup();
    const stopping = await serve({ afterSync: (close) => close(4450, "not for this client") });
    const stopped = open({ ...setup, url: stopping.url });
    await waitFor(() => stopped.error?.code === "refused", "refused");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(stopping.acceptedConnections).toBe(1);

    const other = newSetup();
    let closes = 0;
    const retrying = await serve({ afterSync: (close) => closes++ === 0 && close(4503, "try again later") });
    const retried = open({ ...other, url: retrying.url });
    await waitFor(() => retrying.acceptedConnections === 2 && retried.status === "synced", "the retry");
    expect(retried.error).toBeNull();
  });

  it("waits at least a second, with jitter, on a retry-after hint of 0", async () => {
    const setup = newSetup();
    const syncedAt: number[] = [];
    const server = await serve({
      afterSync: (close) => {
        syncedAt.push(Date.now());
        if (syncedAt.length === 1) close(4429, "too many connections; retry-after=0");
      },
    });
    open({ ...setup, url: server.url, timing: { ...fastTiming, rateLimitDelayMs: 50 } });
    await waitFor(() => syncedAt.length === 2, "the retry", 3_000);
    expect(syncedAt[1]! - syncedAt[0]!).toBeGreaterThanOrEqual(1_000);
  });

  it("keeps a rate-limit wait across a takeover and a reload", async () => {
    const setup = newSetup();
    const connectedAt: number[] = [];
    let closedAt = 0;
    const server = await serve({
      afterSync: (close) => {
        connectedAt.push(Date.now());
        if (connectedAt.length === 1) {
          closedAt = Date.now();
          close(4429, "too many connections; retry-after=1.5");
        }
      },
    });
    const first = open({ ...setup, url: server.url });
    await waitFor(() => first.isLeader && connectedAt.length === 1, "first connects");
    const second = open({ ...setup, url: server.url });
    await second.whenLoaded;
    await waitFor(() => closedAt > 0 && first.status === "offline", "the 4429");
    // The leader goes away while it waits: the next tab takes over and must not connect sooner.
    await closeProvider(first);
    await waitFor(() => second.isLeader, "the takeover");
    await new Promise((resolve) => setTimeout(resolve, 300));
    // ...and a reload of that tab must not either.
    await closeProvider(second);
    const reloaded = open({ ...setup, url: server.url });
    await waitFor(() => connectedAt.length === 2, "the retry", 4_000);
    expect(connectedAt[1]! - closedAt).toBeGreaterThanOrEqual(1_500);
    await waitFor(() => reloaded.status === "synced", "synced");
  });

  it("reconnects read-only when the role is lowered, and keeps receiving updates", async () => {
    const setup = newSetup();
    let role: "edit" | "read" = "edit";
    const server = await serve({ access: (token) => (token === "writer" ? "edit" : role) });
    const provider = open({ ...setup, url: server.url, token: () => "reader" });
    const writer = open({ databaseName: `${setup.databaseName}-writer`, documentId: setup.documentId, url: server.url, token: () => "writer" });
    await waitFor(() => provider.status === "synced" && writer.status === "synced", "both synced");
    role = "read";
    type(provider, "not allowed");
    await waitFor(() => provider.error?.code === "read-only", "read-only");
    await waitFor(() => server.acceptedConnections === 3, "the read-only reconnect");
    type(writer, "from the writer");
    await waitFor(() => text(provider.doc).includes("from the writer"), "the writer's edit to arrive");
    await new Promise((resolve) => setTimeout(resolve, 200));
    // It never sends its own edit again, so the server never refuses it again.
    expect(server.acceptedConnections).toBe(3);
    expect(serverText(server, setup.documentId)).toBe("from the writer");
    expect(provider.pendingChanges).toBe(1);
  });

  it("reports read-only refusal as an error and reconnects read-only once", async () => {
    const setup = newSetup();
    const server = await serve({ access: () => "read" });
    const provider = open({ ...setup, url: server.url });
    await waitFor(() => provider.status === "synced", "synced");
    type(provider, "not allowed");
    await waitFor(() => provider.status === "error", "the refusal");
    expect(provider.error?.code).toBe("read-only");
    await new Promise((resolve) => setTimeout(resolve, 200));
    // One read-only reconnect, then no more.
    expect(server.acceptedConnections).toBe(2);
    expect(text(provider.doc)).toBe("not allowed");
  });

  it("shares presence between tabs and through the server", async () => {
    const setup = newSetup();
    const server = await serve();
    const tabA = open({ ...setup, url: server.url });
    const tabB = open({ ...setup, url: server.url });
    // Another person, in another browser (another database).
    const other = open({ databaseName: `${setup.databaseName}-other`, documentId: setup.documentId, url: server.url });
    await waitFor(() => [tabA, tabB, other].every((p) => p.status === "synced"), "all synced");

    tabA.awareness.setLocalState({ name: "tab A" });
    tabB.awareness.setLocalState({ name: "tab B" });
    other.awareness.setLocalState({ name: "other" });
    const names = (provider: OfflineProvider) =>
      [...provider.awareness.getStates().values()].map((state) => state.name as string).sort();
    await waitFor(() => names(tabA).length === 3 && names(tabB).length === 3 && names(other).length === 3, "everyone to see everyone");
    expect(names(other)).toEqual(["other", "tab A", "tab B"]);
  });

  it("keeps the pending count across a reload", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const first = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    await first.whenLoaded;
    // Leading, not just holding the lock: the takeover has loaded the stored counts.
    await waitFor(() => first.isLeader && first.status === "offline", "leader");
    type(first, "1");
    type(first, "2");
    type(first, "3");
    expect(first.pendingChanges).toBe(3);
    await closeProvider(first);

    const second = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    await second.whenLoaded;
    await waitFor(() => second.isLeader && second.status === "offline", "leader");
    expect(second.pendingChanges).toBe(3);
    const server = await serve({ port });
    await waitFor(() => second.status === "synced", "synced");
    expect(second.pendingChanges).toBe(0);
    expect(serverText(server, setup.documentId)).toBe("123");
  });

  it("compacts again only after that many new records, when compaction can't go below the limit", async () => {
    const setup = newSetup();
    const { LocalStore } = await import("../src/local-store.ts");
    const prototype = LocalStore.prototype;
    const originalCount = prototype.recordCount;
    const originalCompact = prototype.compact;
    let compactions = 0;
    // A document so large that compaction leaves more records (chunks under the limit) than the threshold.
    prototype.recordCount = async () => 30;
    prototype.compact = async function (this: typeof prototype, extra?: Uint8Array) {
      compactions += 1;
      return originalCompact.call(this, extra);
    };
    restorers.push(() => {
      prototype.recordCount = originalCount;
      prototype.compact = originalCompact;
    });
    const provider = open({ ...setup, compactAfterUpdates: 10 });
    await provider.whenLoaded;
    for (let i = 0; i < 25; i++) {
      type(provider, String(i % 10));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    // 25 writes after a compaction left 30 records: one compaction per 10 new records, not one per write.
    expect(compactions).toBeLessThanOrEqual(3);
  });

  it("compacts after the configured number of updates without losing any", async () => {
    const setup = newSetup();
    const provider = open({ ...setup, compactAfterUpdates: 5 });
    await provider.whenLoaded;
    for (let i = 0; i < 12; i++) type(provider, String(i % 10));
    await closeProvider(provider);
    const reopened = await reopenLocally(setup);
    expect(text(reopened.doc)).toBe("012345678901");
    expect(await countRecords(setup.databaseName)).toBeLessThanOrEqual(5);
  });

  describe("storage quota", () => {
    it("compacts to make room, then surfaces storage-full and recovers once there is room", async () => {
      const setup = newSetup();
      const provider = open(setup);
      await provider.whenLoaded;
      type(provider, "a");
      type(provider, "b");

      // One failed append: compacting everything into one record makes room.
      let failNextAdd = true;
      patchObjectStore("add", (original, store, args) => {
        if (failNextAdd) {
          failNextAdd = false;
          throw new DOMException("quota", "QuotaExceededError");
        }
        return original.apply(store, args as Parameters<IDBObjectStore["add"]>);
      });
      type(provider, "c");
      await waitFor(() => !failNextAdd, "the failing write");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(provider.error).toBeNull();

      // Now nothing fits: the error surfaces, the edit stays in memory.
      const isFull = { value: true };
      patchObjectStore("put", (original, store, args) => {
        if (isFull.value) throw new DOMException("quota", "QuotaExceededError");
        return original.apply(store, args as Parameters<IDBObjectStore["put"]>);
      });
      patchObjectStore("add", (original, store, args) => {
        if (isFull.value) throw new DOMException("quota", "QuotaExceededError");
        return original.apply(store, args as Parameters<IDBObjectStore["add"]>);
      });
      type(provider, "d");
      await waitFor(() => provider.status === "error", "storage-full");
      expect(provider.error?.code).toBe("storage-full");
      expect(text(provider.doc)).toBe("abcd");

      // Space is freed: the next edit stores the whole state, the error clears.
      isFull.value = false;
      type(provider, "e");
      await waitFor(() => provider.error === null, "the error to clear");
      await closeProvider(provider);
      for (const restore of restorers.splice(0)) restore();
      const reopened = await reopenLocally(setup);
      expect(text(reopened.doc)).toBe("abcde");
    });
  });

  it("runs at most one whole-document write while storage stays full, however fast you type", async () => {
    const setup = newSetup();
    const provider = open(setup);
    await provider.whenLoaded;
    type(provider, "a");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { LocalStore } = await import("../src/local-store.ts");
    let compactions = 0;
    const prototype = LocalStore.prototype;
    const original = prototype.compact;
    prototype.compact = function (this: typeof prototype, extra?: Uint8Array) {
      compactions += 1;
      return original.call(this, extra);
    };
    restorers.push(() => {
      prototype.compact = original;
    });
    const full = () => {
      throw new DOMException("quota", "QuotaExceededError");
    };
    patchObjectStore("add", full);
    patchObjectStore("put", full);
    for (let i = 0; i < 50; i++) type(provider, "x");
    await waitFor(() => provider.error?.code === "storage-full", "storage-full");
    await new Promise((resolve) => setTimeout(resolve, 300));
    // One immediate recovery attempt, then retries on a backoff, not two per keystroke.
    expect(compactions).toBeLessThanOrEqual(3);
  });

  describe("encryption", () => {
    it("round-trips an encrypted local copy and refuses a wrong key without touching it", async () => {
      const setup = newSetup();
      const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      const writer = open({ ...setup, encryptionKey: key });
      await writer.whenLoaded;
      type(writer, "private notes");
      await closeProvider(writer);

      const wrongKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      const intruder = await reopenLocally(setup, { encryptionKey: wrongKey });
      expect(intruder.status).toBe("error");
      expect(intruder.error?.code).toBe("local-copy-unreadable");
      expect(text(intruder.doc)).toBe("");
      type(intruder, "must not be written");
      await closeProvider(intruder);

      const reader = await reopenLocally(setup, { encryptionKey: key });
      expect(reader.error).toBeNull();
      expect(text(reader.doc)).toBe("private notes");
    });
  });

  it("clears the local copy on sign-out", async () => {
    const setup = newSetup();
    const provider = open(setup);
    await provider.whenLoaded;
    type(provider, "to be cleared");
    await closeProvider(provider);
    // Typed before the tab even became leader: still counted, so a plain clear refuses.
    await expect(clearLocalCopy("all", { databaseName: setup.databaseName })).rejects.toMatchObject({ code: "pending-changes" });
    await clearLocalCopy("all", { databaseName: setup.databaseName, force: true });
    const reopened = await reopenLocally(setup);
    expect(text(reopened.doc)).toBe("");
  });
});

function patchObjectStore<K extends "add" | "put">(
  method: K,
  replacement: (original: IDBObjectStore[K], store: IDBObjectStore, args: unknown[]) => IDBRequest,
): void {
  const prototype = globalThis.IDBObjectStore.prototype;
  const original = prototype[method];
  (prototype as unknown as Record<string, unknown>)[method] = function (this: IDBObjectStore, ...args: unknown[]) {
    return replacement(original, this, args);
  };
  restorers.unshift(() => {
    (prototype as unknown as Record<string, unknown>)[method] = original;
  });
}

async function countRecords(databaseName: string): Promise<number> {
  const db = await new Promise<IDBDatabase>((resolve) => {
    const request = indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
  });
  const count = await new Promise<number>((resolve) => {
    const request = db.transaction("updates").objectStore("updates").count();
    request.onsuccess = () => resolve(request.result);
  });
  db.close();
  return count;
}

describe("saved counts", () => {
  function countMessage(...bytes: number[]): Uint8Array {
    return new Uint8Array([100, ...bytes]);
  }

  function varUint(value: number): number[] {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, value);
    return [...encoding.toUint8Array(encoder)];
  }

  it("offers molat.saved next to molat", async () => {
    const setup = newSetup();
    const server = await serve({ savedCounts: true });
    const provider = open({ ...setup, url: server.url, token: "t" });
    await waitFor(() => provider.status === "synced", "synced");
    expect(server.offeredProtocols[0]).toEqual(expect.arrayContaining(["molat", "molat.saved"]));
  });

  it("confirms edits from the server's counts without asking with a step 1", async () => {
    const setup = newSetup();
    const server = await serve({ savedCounts: true });
    const provider = open({ ...setup, url: server.url });
    await waitFor(() => provider.status === "synced", "synced");
    const stepOnes = server.stepOnesReceived;
    for (let i = 0; i < 3; i++) {
      type(provider, `edit ${i} `);
      await waitFor(() => provider.status === "synced" && provider.pendingChanges === 0, `edit ${i} confirmed`);
    }
    expect(serverText(server, setup.documentId)).toBe("edit 0 edit 1 edit 2 ");
    expect(server.stepOnesReceived).toBe(stepOnes);
  });

  it("still confirms with step 2 replies when the server sends no counts", async () => {
    const setup = newSetup();
    const server = await serve();
    const provider = open({ ...setup, url: server.url });
    await waitFor(() => provider.status === "synced", "synced");
    const stepOnes = server.stepOnesReceived;
    type(provider, "plain");
    await waitFor(() => provider.status === "synced" && provider.pendingChanges === 0, "edit confirmed");
    expect(server.stepOnesReceived).toBeGreaterThan(stepOnes);
  });

  it("doesn't confirm an edit before its count, and confirms it on the next connection after a reconnect", async () => {
    const setup = newSetup();
    const server = await serve({ savedCounts: true });
    const provider = open({ ...setup, url: server.url });
    await waitFor(() => provider.status === "synced", "synced");
    type(provider, "one ");
    await waitFor(() => provider.pendingChanges === 0, "first edit confirmed");
    server.holdSavedCounts = true;
    type(provider, "two");
    await waitFor(() => serverText(server, setup.documentId) === "one two", "the server applied the edit");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(provider.pendingChanges).toBe(1);
    // The new connection counts from zero: the old connection's count can't confirm anything on it.
    server.holdSavedCounts = false;
    server.closeConnections(1012, "restart");
    await waitFor(() => server.acceptedConnections >= 2 && provider.status === "synced" && provider.pendingChanges === 0, "confirmed on the new connection");
    expect(serverText(server, setup.documentId)).toBe("one two");
  });

  it("ignores counts that are malformed, huge, backwards or past what was sent, and keeps the connection", async () => {
    const setup = newSetup();
    const server = await serve({ savedCounts: true });
    const provider = open({ ...setup, url: server.url });
    await waitFor(() => provider.status === "synced", "synced");
    type(provider, "one ");
    await waitFor(() => provider.pendingChanges === 0, "first edit confirmed");
    // Two update messages sent so far on this connection (the handshake's step 2 and the edit), both counted.
    server.holdSavedCounts = true;
    type(provider, "two");
    await waitFor(() => serverText(server, setup.documentId) === "one two", "the server applied the edit");
    const hostile = [
      countMessage(...varUint(1)), // backwards
      countMessage(...varUint(2)), // not growing
      countMessage(...varUint(4)), // past the three sent
      countMessage(...varUint(2 ** 50)), // huge
      countMessage(...new Array(200).fill(0xff), 0x01), // a run of continuation bytes
      countMessage(0x80), // cut off
      countMessage(), // empty
      countMessage(...varUint(3), 0x00), // trailing bytes
    ];
    for (const message of hostile) server.sendToClients(message);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(provider.pendingChanges).toBe(1);
    expect(server.acceptedConnections).toBe(1);
    server.sendToClients(countMessage(...varUint(3)));
    await waitFor(() => provider.pendingChanges === 0, "the real count confirms it");
    expect(server.acceptedConnections).toBe(1);
  });

  it("destroy() does not wait for the reply timeout when the count has arrived before the confirm delay ends", async () => {
    const setup = newSetup();
    const server = await serve({ savedCounts: true });
    const timing = { ...fastTiming, confirmDelayMs: 1_000, replyTimeoutMs: 4_000 };
    const provider = open({ ...setup, url: server.url, timing });
    await waitFor(() => provider.status === "synced", "synced");
    type(provider, "quick close");
    await waitFor(() => serverText(server, setup.documentId) === "quick close", "the server applied the edit");
    // The server's count is in; the confirm delay (1 s) has not ended.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(provider.pendingChanges).toBe(1);

    const started = Date.now();
    await closeProvider(provider);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("doesn't let a count the client never earned start counting mode", async () => {
    const setup = newSetup();
    const server = await serve();
    const provider = open({ ...setup, url: server.url });
    await waitFor(() => provider.status === "synced", "synced");
    server.sendToClients(countMessage(...varUint(99)));
    const stepOnes = server.stepOnesReceived;
    type(provider, "still step 2");
    await waitFor(() => provider.status === "synced" && provider.pendingChanges === 0, "edit confirmed");
    expect(server.stepOnesReceived).toBeGreaterThan(stepOnes);
  });
});
