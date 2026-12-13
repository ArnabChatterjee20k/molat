// What the adapter does on molat-server's wire, beyond the kit's rules: token transport, close codes, one message per
// send, and noticing that the server lost updates.
import { isBackendError, type ChannelStatus, type PresenceChannel, type PresencePeer, type UpdateChannel } from "@molat/backend";
import type { Actor } from "@molat/engine";
import { createManualClock } from "@molat/backend-conformance";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createMolatBackend, type WebSocketConstructor, type WebSocketLike } from "../src/index.ts";
import { messageType, syncMessage, syncStep } from "../src/wire.ts";
import { startServer, type TestServer } from "./molat-server.ts";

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

describe("lost updates", () => {
  it("refuses a cursor that covers updates the server lost, and restore recovery brings them back", async () => {
    const target = await server({ flushIntervalMs: 60_000 });
    const id = documentId();
    const { channel } = open(target, id);
    const doc = new Y.Doc();
    const kept = await channel.loadSince(null);
    await channel.send(edit(doc, "lost "));
    const { cursor } = await channel.loadSince(kept.cursor);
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
