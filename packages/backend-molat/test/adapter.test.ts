// What the adapter does on molat-server's wire, beyond the kit's rules: token transport, close codes, one message per
// send, and noticing that the server lost updates.
import { isBackendError, type ChannelStatus, type PresenceChannel, type PresencePeer, type UpdateChannel } from "@molat/backend";
import type { Actor } from "@molat/engine";
import { createManualClock } from "@molat/backend-conformance";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { documentConnections } from "../src/backend.ts";
import { Connection } from "../src/connection.ts";
import { createMolatBackend, type WebSocketConstructor, type WebSocketLike } from "../src/index.ts";
import { MolatPresenceChannel, systemClock } from "../src/presence-channel.ts";
import { MolatUpdateChannel } from "../src/update-channel.ts";
import { messageType, readMessage, syncMessage, syncStep } from "../src/wire.ts";
import { createMemoryStore, startServer, type TestServer } from "./molat-server.ts";
import type { DocumentStore } from "@molat/server";

const servers: TestServer[] = [];
const channels: (UpdateChannel | PresenceChannel)[] = [];
afterEach(async () => {
  for (const channel of channels.splice(0)) channel.close();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

let count = 0;
const actor = (): Actor => ({ kind: "user", id: `user-${++count}` });
const documentId = () => `adapter-${++count}`;

async function server(options: Parameters<typeof startServer>[0] = {}): Promise<TestServer> {
  const started = await startServer(options);
  servers.push(started);
  return started;
}

/** Records what the adapter opens and sends. */
function recordingWebSocket() {
  const opened: { url: string; protocols: string[] }[] = [];
  const sent: Uint8Array[] = [];
  const Native = (globalThis as unknown as { WebSocket: WebSocketConstructor }).WebSocket;
  const Recording = function (url: string, protocols: string[]): WebSocketLike {
    opened.push({ url, protocols });
    const socket = new Native(url, protocols);
    const send = socket.send.bind(socket);
    socket.send = (data: Uint8Array) => {
      sent.push(data);
      send(data);
    };
    return socket;
  } as unknown as WebSocketConstructor;
  return { opened, sent, WebSocket: Recording };
}

function open(target: TestServer, id: string, options: { access?: "edit" | "read"; isReadOnly?: boolean; maxMessageBytes?: number; WebSocket?: WebSocketConstructor } = {}) {
  const who = actor();
  const channel = createMolatBackend({
    url: target.url,
    identity: { actor: who, token: async () => target.token(who, options.access ?? "edit") },
    timeoutMs: 2000,
    ...(options.isReadOnly === undefined ? {} : { isReadOnly: options.isReadOnly }),
    ...(options.maxMessageBytes === undefined ? {} : { maxMessageBytes: options.maxMessageBytes }),
    ...(options.WebSocket ? { WebSocket: options.WebSocket } : {}),
  }).updates!(id);
  channels.push(channel);
  const statuses: ChannelStatus[] = [];
  channel.onStatus((status) => statuses.push(status));
  return { channel, statuses };
}

function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const poll = () => (check() ? resolve() : Date.now() > deadline ? reject(new Error("timed out")) : setTimeout(poll, 10));
    poll();
  });
}

function edit(doc: Y.Doc, text: string): Uint8Array {
  const before = Y.encodeStateVector(doc);
  doc.getText("t").insert(0, text);
  return Y.encodeStateAsUpdate(doc, before);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => "resolved",
    (error: unknown) => error,
  );
}

describe("the token", () => {
  it("is offered as the molat.token subprotocol next to molat, never in the URL", async () => {
    const target = await server();
    const recording = recordingWebSocket();
    const { channel } = open(target, documentId(), { WebSocket: recording.WebSocket });
    await channel.loadSince(null);
    const [{ url, protocols }] = recording.opened as [{ url: string; protocols: string[] }];
    expect(url).toMatch(/\/collab\/adapter-\d+$/);
    expect(url).not.toContain("token");
    expect(protocols[0]).toBe("molat");
    expect(protocols[1]).toMatch(/^molat\.token\.[\w-]+\.[\w-]+\.[\w-]+$/);
  });
});

describe("close codes", () => {
  it("reports a 1009 close (message too big) as too-large, and never goes offline for it", async () => {
    // The adapter is told the server takes 64 KiB, but this one takes 4 KiB, so the server closes with 1009.
    const target = await server({ maxMessageBytes: 4096 });
    const { channel, statuses } = open(target, documentId(), { maxMessageBytes: 64 * 1024 });
    await channel.loadSince(null);
    const error = await rejection(channel.send(edit(new Y.Doc(), "x".repeat(10_000))));
    expect(isBackendError(error) && error.kind).toBe("too-large");
    expect(statuses.map((status) => status.state)).not.toContain("offline");
    expect(statuses.some((status) => status.error?.kind === "too-large")).toBe(true);
    // It reconnects, and smaller updates go through.
    await channel.send(edit(new Y.Doc(), "small"));
  });

  it("reports a 4403 close (a reader sent a change) as forbidden, and is read-only from then on", async () => {
    const target = await server();
    const { channel } = open(target, documentId(), { access: "read", isReadOnly: false });
    await channel.loadSince(null);
    const error = await rejection(channel.send(edit(new Y.Doc(), "no")));
    expect(isBackendError(error) && error.kind).toBe("forbidden");
    await waitFor(() => channel.status.state === "online");
    expect(channel.status.isReadOnly).toBe(true);
    const again = await rejection(channel.send(edit(new Y.Doc(), "no")));
    expect(isBackendError(again) && again.kind).toBe("forbidden");
  });

  it("refuses an update over the stated limit before sending it, so the connection stays up", async () => {
    const target = await server({ maxMessageBytes: 4096 });
    const recording = recordingWebSocket();
    const { channel, statuses } = open(target, documentId(), { maxMessageBytes: 4096, WebSocket: recording.WebSocket });
    await channel.loadSince(null);
    const sentBefore = recording.sent.length;
    const error = await rejection(channel.send(edit(new Y.Doc(), "x".repeat(5000))));
    expect(isBackendError(error) && error.kind).toBe("too-large");
    expect(recording.sent.length).toBe(sentBefore);
    expect(statuses.filter((status) => status.state !== "online")).toEqual([]);
  });

  it("states the server's message cap minus the sync framing", async () => {
    const target = await server();
    const { channel } = open(target, documentId(), { maxMessageBytes: 64 * 1024 });
    await waitFor(() => channel.status.state === "online");
    expect(channel.status.limits?.maxUpdateBytes).toBe(64 * 1024 - 7);
    expect(channel.limits?.maxUpdateBytes).toBe(64 * 1024 - 7);
  });
});

describe("sending", () => {
  it("sends each update as its own message, and never answers the server's step 1 with a merged diff", async () => {
    const target = await server();
    const recording = recordingWebSocket();
    const id = documentId();
    const { channel } = open(target, id, { WebSocket: recording.WebSocket });
    const doc = new Y.Doc();
    const updates = [edit(doc, "a"), edit(doc, "b"), edit(doc, "c")];
    await Promise.all(updates.map((update) => channel.send(update)));
    const kinds = recording.sent.map((message) => (message[0] === messageType.sync ? message[1] : -1));
    expect(kinds.filter((kind) => kind === syncStep.update)).toHaveLength(3);
    expect(kinds).not.toContain(syncStep.missing);
    const reader = open(target, id).channel;
    const loaded = new Y.Doc();
    for (const update of (await reader.loadSince(null)).updates) Y.applyUpdate(loaded, update);
    expect(loaded.getText("t").toString()).toBe("cba");
  });
});

/** A store that can lose everything written so far, as a restore from an older backup would. */
function lossyStore(): { store: DocumentStore; lose(): void } {
  let current = createMemoryStore();
  const store: DocumentStore = {
    load: (documentId) => current.load(documentId),
    appendUpdate: (documentId, update) => current.appendUpdate(documentId, update),
    compact: (documentId, state, basedOnVersion) => current.compact(documentId, state, basedOnVersion),
    isReady: () => current.isReady(),
  };
  return { store, lose: () => (current = createMemoryStore()) };
}

describe("lost updates", () => {
  it("refuses a cursor that covers updates the server lost, and restore recovery brings them back", async () => {
    // The server confirms an update only once it is stored, so the loss comes from storage: a database restored from an older backup.
    const lossy = lossyStore();
    const target = await server({ store: lossy.store });
    const id = documentId();
    const { channel } = open(target, id);
    const doc = new Y.Doc();
    const kept = await channel.loadSince(null);
    await channel.send(edit(doc, "lost "));
    const { cursor } = await channel.loadSince(kept.cursor);
    lossy.lose();
    await target.crash();
    await waitFor(() => channel.status.state === "online");
    const error = await rejection(channel.loadSince(cursor));
    expect(isBackendError(error) && error.kind).toBe("invalid");
    // Restore recovery, as the editor does it: load everything, then send what the server lacks.
    const stored = new Y.Doc();
    for (const update of (await channel.loadSince(null)).updates) Y.applyUpdate(stored, update);
    await channel.send(Y.encodeStateAsUpdate(doc, Y.encodeStateVector(stored)));
    const fresh = new Y.Doc();
    for (const update of (await open(target, id).channel.loadSince(null)).updates) Y.applyUpdate(fresh, update);
    expect(fresh.getText("t").toString()).toBe("lost ");
  });
});

describe("document ids", () => {
  it("refuses an id molat-server can't serve with invalid, without connecting", async () => {
    const target = await server();
    const recording = recordingWebSocket();
    const { channel } = open(target, "not/a valid id", { WebSocket: recording.WebSocket });
    expect(channel.status.error?.kind).toBe("invalid");
    const error = await rejection(channel.loadSince(null));
    expect(isBackendError(error) && error.kind).toBe("invalid");
    expect(recording.opened).toEqual([]);
  });
});

describe("presence", () => {
  it("is shown to others again as soon as it reconnects, without waiting for the next republish", async () => {
    const target = await server();
    const id = documentId();
    // A manual clock that never moves, so no republish can hide a state the server ignored after the reconnect.
    const clock = createManualClock(Date.now());
    const sockets: WebSocketLike[] = [];
    const Native = (globalThis as unknown as { WebSocket: WebSocketConstructor }).WebSocket;
    const Tracked = function (url: string, protocols: string[]): WebSocketLike {
      const socket = new Native(url, protocols);
      sockets.push(socket);
      return socket;
    } as unknown as WebSocketConstructor;
    const presenceOf = (who: Actor, WebSocket?: WebSocketConstructor) => {
      const channel = createMolatBackend({
        url: target.url,
        identity: { actor: who, token: async () => target.token(who, "edit") },
        clock,
        timeoutMs: 2000,
        ...(WebSocket ? { WebSocket } : {}),
      }).presence!(id);
      channels.push(channel);
      return channel;
    };
    const alice = actor();
    const alicePresence = presenceOf(alice, Tracked);
    let seen: readonly PresencePeer[] = [];
    presenceOf(actor()).subscribe((peers) => (seen = peers));
    const seesAlice = () => seen.some((peer) => peer.actor.id === alice.id);
    await alicePresence.publish({ cursor: 1 });
    await waitFor(seesAlice);
    // Alice's connection drops; the server forgets her presence, and her channel reconnects.
    sockets[0]!.close();
    await waitFor(() => !seesAlice());
    await waitFor(() => sockets.length === 2 && sockets[1]!.readyState === 1);
    await waitFor(seesAlice, 1500);
  });
});

describe("an agent's edit over MCP", () => {
  it("shows the agent, with its model and run, under the Yjs client id it writes under", async () => {
    const target = await server();
    const id = documentId();
    const { channel } = open(target, id);
    const who = actor();
    const presence = createMolatBackend({ url: target.url, identity: { actor: who, token: async () => target.token(who, "read") }, timeoutMs: 2000 }).presence!(id);
    channels.push(presence);
    let seen: readonly PresencePeer[] = [];
    presence.subscribe((peers) => (seen = peers));
    await presence.publish({ caret: null });
    const doc = new Y.Doc();
    channel.subscribe((updates) => updates.forEach((update) => Y.applyUpdate(doc, update)));
    await channel.loadSince(null);

    const bot: Actor = { kind: "agent", id: "writer-bot" };
    const call = async (name: string, args: object) => {
      const reply = await fetch(`${target.url.replace("ws:", "http:")}/mcp/${id}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${target.token(bot, "edit")}`, "molat-agent-model": "some-model", "molat-run-id": "run-7" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return ((await reply.json()) as { result: { isError?: boolean; structuredContent: { rootHash: string } } }).result;
    };
    const { rootHash } = (await call("read_document", {})).structuredContent;
    const edit = await call("insert_blocks", { at: { parentId: null, index: 0 }, blocks: [{ type: "paragraph", content: [{ text: "hi" }] }], expectedBlocks: { $root: rootHash } });
    expect(edit.isError, JSON.stringify(edit)).not.toBe(true);
    await waitFor(() => doc.store.clients.size > 0 && seen.length > 0);
    expect(seen).toMatchObject([{ actor: { ...bot, model: "some-model", runId: "run-7" }, isVerified: true, state: { clientId: [...doc.store.clients.keys()][0]! } }]);
  });
});

describe("a malformed answer", () => {
  it("rejects loadSince with invalid, never a stray error, when the server's step 2 isn't an update", async () => {
    // A server that answers every step 1 with bytes that don't decode as a Yjs update.
    const Garbling = function (): WebSocketLike {
      const socket: WebSocketLike = {
        binaryType: "arraybuffer",
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: Uint8Array) {
          if (data[0] !== messageType.sync || data[1] !== syncStep.stateVector) return;
          const reply = syncMessage(syncStep.missing, new Uint8Array([5, 200, 1, 2]));
          setTimeout(() => socket.onmessage?.({ data: reply.buffer.slice(reply.byteOffset, reply.byteOffset + reply.byteLength) }), 0);
        },
        close() {},
      };
      setTimeout(() => socket.onopen?.({}), 0);
      return socket;
    } as unknown as WebSocketConstructor;
    const who = actor();
    const channel = createMolatBackend({ url: "ws://127.0.0.1:1", identity: { actor: who, token: async () => "token" }, timeoutMs: 2000, WebSocket: Garbling }).updates!(documentId());
    channels.push(channel);
    const error = await rejection(channel.loadSince(null));
    expect(isBackendError(error) && error.kind).toBe("invalid");
  });
});

describe("presence ids", () => {
  it("reuses a closed presence channel's id, so reopening presence never makes the server close the shared connection", async () => {
    const target = await server();
    const id = documentId();
    const who = actor();
    const backend = createMolatBackend({ url: target.url, identity: { actor: who, token: async () => target.token(who, "edit") }, timeoutMs: 2000 });
    const updates = backend.updates!(id);
    channels.push(updates);
    const errors: string[] = [];
    updates.onStatus((status) => {
      if (status.error) errors.push(status.error.message);
    });
    await updates.loadSince(null);
    // molat-server lets one connection hold 4 presence ids, and keeps an id until the connection closes.
    for (let i = 0; i < 6; i++) {
      const presence = backend.presence!(id);
      await presence.publish({ round: i });
      presence.close();
    }
    await updates.send(edit(new Y.Doc(), "still connected"));
    expect(errors).toEqual([]);
  });

  it("carries a reused id's clock on, so others see every reopened channel's state", async () => {
    const target = await server();
    const id = documentId();
    // A manual clock that never moves, so no republish can push a state past a clock the server already holds.
    const clock = createManualClock(Date.now());
    const alice = actor();
    const backend = createMolatBackend({ url: target.url, identity: { actor: alice, token: async () => target.token(alice, "edit") }, clock, timeoutMs: 2000 });
    const updates = backend.updates!(id);
    channels.push(updates);
    await updates.loadSince(null); // holds the connection open across the presence channels
    const bob = actor();
    const watcher = createMolatBackend({ url: target.url, identity: { actor: bob, token: async () => target.token(bob, "edit") }, clock, timeoutMs: 2000 }).presence!(id);
    channels.push(watcher);
    let seen: readonly PresencePeer[] = [];
    watcher.subscribe((peers) => (seen = peers));
    const seesAlice = (round?: number) => seen.some((peer) => peer.actor.id === alice.id && (round === undefined || (peer.state as { round?: number }).round === round));
    for (let round = 0; round < 4; round++) {
      const presence = backend.presence!(id);
      await presence.publish({ a: 1 });
      await presence.publish({ a: 2 });
      await presence.publish({ a: 3, round });
      await waitFor(() => seesAlice(round), 1500);
      presence.close();
      await waitFor(() => !seesAlice(), 1500);
    }
  });

  it("refuses a fifth presence channel open at once on one document locally, and the connection stays up", async () => {
    const target = await server();
    const id = documentId();
    const who = actor();
    const backend = createMolatBackend({ url: target.url, identity: { actor: who, token: async () => target.token(who, "edit") }, timeoutMs: 2000 });
    const updates = backend.updates!(id);
    channels.push(updates);
    const errors: string[] = [];
    updates.onStatus((status) => {
      if (status.error) errors.push(status.error.message);
    });
    const open = Array.from({ length: 4 }, () => backend.presence!(id));
    channels.push(...open);
    for (const [i, presence] of open.entries()) await presence.publish({ tab: i });
    const fifth = backend.presence!(id);
    channels.push(fifth);
    const error = await rejection(fifth.publish({ tab: 4 }));
    expect(isBackendError(error) && error.kind).toBe("invalid");
    await updates.send(edit(new Y.Doc(), "still connected"));
    expect(errors).toEqual([]);
  });
});

describe("reconnecting", () => {
  it("backs off more each time a server accepts the connection and then closes it", async () => {
    let opened = 0;
    // A server that accepts every connection and closes it at once (1011), as molat-server does when it can't load the room.
    const Refusing = function (): WebSocketLike {
      opened += 1;
      const socket: WebSocketLike = { binaryType: "arraybuffer", readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} };
      setTimeout(() => {
        socket.onopen?.({});
        setTimeout(() => socket.onclose?.({ code: 1011, reason: "document unavailable" }), 0);
      }, 0);
      return socket;
    } as unknown as WebSocketConstructor;
    const who = actor();
    const channel = createMolatBackend({ url: "ws://127.0.0.1:1", identity: { actor: who, token: async () => "token" }, WebSocket: Refusing }).updates!(documentId());
    channels.push(channel);
    const reported = new Set<string>();
    channel.onStatus((status) => status.error && reported.add(status.error.kind));
    await new Promise((resolve) => setTimeout(resolve, 3000));
    // Growing delays (at least 125, 250, 500, 1000 ms) allow at most 5 connections in 3 s; no backoff allows over 12.
    expect(opened).toBeLessThanOrEqual(5);
    expect([...reported]).toEqual(["unavailable"]);
  });
});

describe("document connections", () => {
  it("forget a document once its last channel closes", async () => {
    const target = await server();
    const who = actor();
    const connections = documentConnections(
      (documentId) =>
        new Connection({ url: target.url, documentId, token: async () => target.token(who, "edit"), WebSocket: globalThis.WebSocket as unknown as WebSocketConstructor, timeoutMs: 2000, isReadOnly: undefined, maxUpdateBytes: 1000 }),
    );
    const ids = [documentId(), documentId(), documentId()];
    const open = ids.flatMap((id) => [new MolatUpdateChannel(connections.connectionFor(id), id, 1000), new MolatPresenceChannel(connections.connectionFor(id), systemClock)]);
    expect(connections.size).toBe(3);
    open[0]!.close();
    expect(connections.size).toBe(3); // its presence channel still holds the first document's connection
    for (const channel of open) channel.close();
    expect(connections.size).toBe(0);
    const again = new MolatUpdateChannel(connections.connectionFor(ids[0]!), ids[0]!, 1000);
    channels.push(again);
    expect(connections.size).toBe(1);
  });
});

/**
 * A scripted molat-server for one adapter: `onMessage` gets each sync message the adapter sends, and `reply` puts a
 * message on the wire (on a later tick, as a network would).
 */
function scriptedServer(onMessage: (step: number, payload: Uint8Array, reply: (step: number, payload: Uint8Array) => void, close: (code: number) => void) => void): WebSocketConstructor {
  return function (): WebSocketLike {
    const socket: WebSocketLike = {
      binaryType: "arraybuffer",
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data: Uint8Array) {
        const message = readMessage(data);
        if (message?.kind !== "sync") return;
        const reply = (step: number, payload: Uint8Array) => {
          const bytes = syncMessage(step, payload);
          setTimeout(() => socket.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }), 0);
        };
        onMessage(message.step, message.payload, reply, (code) => setTimeout(() => socket.onclose?.({ code }), 0));
      },
      close() {},
    };
    setTimeout(() => socket.onopen?.({}), 0);
    return socket;
  } as unknown as WebSocketConstructor;
}

function openScripted(WebSocket: WebSocketConstructor): UpdateChannel {
  const who = actor();
  const channel = createMolatBackend({ url: "ws://127.0.0.1:1", identity: { actor: who, token: async () => "token" }, timeoutMs: 2000, WebSocket }).updates!(documentId());
  channels.push(channel);
  return channel;
}

const textOf = (updates: readonly Uint8Array[]): string => {
  const doc = new Y.Doc();
  for (const update of updates) Y.applyUpdate(doc, update);
  return doc.getText("t").toString();
};

describe("requests on one connection", () => {
  it("sends the next sync step 1 only after the previous one was answered, so loadSince racing send still returns the full state", async () => {
    const stored = new Y.Doc();
    stored.getText("t").insert(0, "hello");
    // Like molat-server: a step 1 that a newer step 1 replaces before its answer is encoded gets an empty step 2.
    let waiting: ((step: number, payload: Uint8Array) => void) | null = null;
    const channel = openScripted(
      scriptedServer((step, payload, reply) => {
        if (step === syncStep.update) return void Y.applyUpdate(stored, payload);
        if (step !== syncStep.stateVector) return;
        if (waiting) waiting(syncStep.missing, Y.encodeStateAsUpdate(new Y.Doc()));
        const answer = Y.encodeStateAsUpdate(stored, payload);
        const mine = reply;
        waiting = mine;
        setTimeout(() => {
          if (waiting !== mine) return;
          waiting = null;
          mine(syncStep.missing, answer);
        }, 20);
      }),
    );
    const loaded = channel.loadSince(null);
    const sent = channel.send(edit(new Y.Doc(), "x"));
    const { updates } = await loaded;
    await sent;
    expect(textOf(updates)).toContain("hello");
  });

  it("merges the updates that arrive before a step 2 into the answer to that request", async () => {
    const first = new Y.Doc();
    first.getText("t").insert(0, "one");
    const second = new Y.Doc();
    second.getText("t").insert(0, "two");
    const channel = openScripted(
      scriptedServer((step, _payload, reply) => {
        if (step !== syncStep.stateVector) return;
        reply(syncStep.update, Y.encodeStateAsUpdate(first));
        reply(syncStep.missing, Y.encodeStateAsUpdate(second));
      }),
    );
    const { updates } = await channel.loadSince(null);
    const text = textOf(updates);
    expect(text).toContain("one");
    expect(text).toContain("two");
  });
});

describe("close codes of the server's limits", () => {
  it("reports a 4413 close (the document would grow past its limit) as too-large and never goes offline for it", async () => {
    const channel = openScripted(scriptedServer((step, _payload, _reply, close) => step === syncStep.update && close(4413)));
    const statuses: ChannelStatus[] = [];
    channel.onStatus((status) => statuses.push(status));
    const error = await rejection(channel.send(edit(new Y.Doc(), "x")));
    expect(isBackendError(error) && error.kind).toBe("too-large");
    expect(statuses.map((status) => status.state)).not.toContain("offline");
  });

  it("reports a 4429 close (a rate or connection limit) as rate-limited", async () => {
    // #177 renames this code to 4529 and must update the adapter's mapping and this test.
    const channel = openScripted(scriptedServer((step, _payload, _reply, close) => step === syncStep.update && close(4429)));
    const error = await rejection(channel.send(edit(new Y.Doc(), "x")));
    expect(isBackendError(error) && error.kind).toBe("rate-limited");
  });
});
