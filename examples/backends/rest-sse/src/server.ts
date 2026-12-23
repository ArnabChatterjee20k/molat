// A small realtime backend for Molat: an update log in SQLite, sends and presence over POST, live traffic over
// Server-Sent Events. It stores and relays opaque bytes; it runs no CRDT code.
//
//   GET  /documents/:id/events?for=updates|presence   event stream: hello, then update | peer | leave
//        &replaces=<peerId>                           closes this user's earlier stream, which the client lost
//   GET  /documents/:id/updates?since=<cursor>         -> { updates: [base64], cursor, hasMore }
//   POST /documents/:id/updates                        body: the update bytes -> 204 once stored
//   POST /documents/:id/compact?upTo=<cursor>          body: the merged bytes -> 204
//   POST /documents/:id/presence                       { peerId, state } -> 204 (state null leaves)
//
// Every request needs `Authorization: Bearer <token>`. Refusals include 429 with `Retry-After` (seconds) when a user
// has too many open streams, or writes faster than the rate limit (see `SyncServerLimits`).
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { Actor } from "@molat/engine";
import { toBase64 } from "./base64.ts";
import { parseJson } from "./json.ts";

/** What one user may do with one document. Presence needs read access. */
export type Access = "edit" | "read" | "none";

/** Who a token belongs to, from your own sign-in. Presence shows exactly this, never what a client says. */
export interface User {
  readonly id: string;
  readonly name?: string;
}

/** Time as the server sees it. Injected so tests can move presence timing forward. */
export interface ServerClock {
  now(): number;
  every(ms: number, task: () => void): () => void;
}

export interface SyncServerOptions {
  /** The SQLite file. Created when missing. */
  readonly databasePath: string;
  /** The user a bearer token belongs to, or undefined when it is unknown, expired or revoked. */
  userFor(token: string): User | undefined;
  accessFor(user: User, documentId: string): Access;
  /** Largest update accepted, in bytes. Default 512 KiB. The adapter learns it from the stream's hello. */
  readonly maxUpdateBytes?: number;
  /**
   * Largest merged update a compaction may store. Default and maximum 4 MiB, one page of `GET /updates`, so every
   * row fits in a page the adapter reads. A document past that stays uncompacted.
   */
  readonly maxCompactedBytes?: number;
  readonly clock?: ServerClock;
  /** Per-user caps on open streams and on writes. Every field has a default; see `defaultLimits`. */
  readonly limits?: Partial<SyncServerLimits>;
}

export interface SyncServerLimits {
  /** Event streams one user may hold open at once, across documents. */
  readonly maxStreamsPerUser: number;
  /** Event streams one user may hold open on one document (an editor with a few tabs). */
  readonly maxStreamsPerUserPerDocument: number;
  /** Writes a user may make per second on average (`POST` updates, presence and compact). */
  readonly writesPerSecond: number;
  /** Writes a user may make at once before the average applies. */
  readonly writeBurst: number;
}

/** Generous for people, and a hard stop for a script. Real time, not the injected clock, so tests that move the clock don't refill it. */
export const defaultLimits: SyncServerLimits = { maxStreamsPerUser: 20, maxStreamsPerUserPerDocument: 8, writesPerSecond: 20, writeBurst: 100 };
/** What a refused stream is told to wait, in seconds. */
const streamRetryAfterSeconds = 1;

export const defaultMaxUpdateBytes = 512 * 1024;
/** A peer not heard from for this long is dropped (`presenceTiming.staleAfterMs` in @molat/backend). */
export const staleAfterMs = 30_000;
/** Largest presence state, as UTF-8 JSON (`maxPresenceStateBytes` in @molat/backend). */
export const maxPresenceStateBytes = 4096;
/** How much of the log one `GET /updates` returns; the adapter asks again while `hasMore`. No row is bigger. */
export const pageBytes = 4 * 1024 * 1024;
const pageRows = 512;

const systemClock: ServerClock = {
  now: () => Date.now(),
  every(ms, task) {
    const timer = setInterval(task, ms);
    timer.unref();
    return () => clearInterval(timer);
  },
};

const documentIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const cursorPattern = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d{1,15})$/;
const encoder = new TextEncoder();

class Refusal extends Error {
  readonly status: number;
  /** For a 429: how long to wait, in whole seconds. */
  readonly retryAfterSeconds: number | undefined;
  constructor(status: number, message: string, retryAfterSeconds?: number) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Creates the tables this server uses, if they're missing. Operator scripts call it too. */
export function openDatabase(databasePath: string): DatabaseSync {
  const database = new DatabaseSync(databasePath);
  // WAL with synchronous=FULL: a commit is on disk when it returns, so a crash right after loses nothing.
  // busy_timeout: an operator script may hold the write lock for a moment.
  database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
  database.exec(`
    CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS updates (document_id TEXT NOT NULL, seq INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (document_id, seq));
    CREATE TABLE IF NOT EXISTS replaced_updates (document_id TEXT NOT NULL, seq INTEGER NOT NULL, bytes BLOB NOT NULL, replaced_at INTEGER NOT NULL);
  `);
  return database;
}

/** Runs `work` in one write transaction: BEGIN IMMEDIATE takes the write lock first, so writers commit in turn. */
export function inTransaction<T>(database: DatabaseSync, work: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

interface Peer {
  readonly peerId: string;
  readonly user: User;
  readonly response: ServerResponse;
  state: unknown;
  updatedAt: number;
}

/** One user's open event stream. */
interface OpenStream {
  readonly documentId: string;
  /** Ends it now: it no longer counts, and its peer leaves. */
  close(): void;
}

interface Room {
  readonly updateStreams: Set<ServerResponse>;
  readonly peers: Map<string, Peer>;
}

export function createSyncServer(options: SyncServerOptions): Server {
  const maxUpdateBytes = options.maxUpdateBytes ?? defaultMaxUpdateBytes;
  const maxCompactedBytes = options.maxCompactedBytes ?? pageBytes;
  if (maxUpdateBytes > pageBytes || maxCompactedBytes > pageBytes) throw new RangeError(`maxUpdateBytes and maxCompactedBytes are at most ${pageBytes}`);
  const clock = options.clock ?? systemClock;
  const database = openDatabase(options.databasePath);
  const rooms = new Map<string, Room>();
  const limits = { ...defaultLimits, ...options.limits };
  // Each user's open streams by the peer id their hello gave, and each user's write allowance (a token bucket).
  const openStreams = new Map<string, Map<string, OpenStream>>();
  const writeBuckets = new Map<string, { tokens: number; at: number }>();

  const ensureDocument = database.prepare("INSERT INTO documents (id, incarnation, seq) VALUES (?, ?, 0) ON CONFLICT (id) DO NOTHING");
  const position = database.prepare("SELECT incarnation, seq FROM documents WHERE id = ?");
  // The row lock: this UPDATE takes the next seq inside the write transaction, so seqs commit in order.
  const nextSeq = database.prepare("UPDATE documents SET seq = seq + 1 WHERE id = ? RETURNING incarnation, seq");
  const insertUpdate = database.prepare("INSERT INTO updates (document_id, seq, bytes) VALUES (?, ?, ?)");
  const updatesAfter = database.prepare("SELECT seq, bytes FROM updates WHERE document_id = ? AND seq > ? ORDER BY seq LIMIT ?");
  const moveReplaced = database.prepare("INSERT INTO replaced_updates (document_id, seq, bytes, replaced_at) SELECT document_id, seq, bytes, ? FROM updates WHERE document_id = ? AND seq <= ?");
  const deleteReplaced = database.prepare("DELETE FROM updates WHERE document_id = ? AND seq <= ?");

  function roomOf(documentId: string): Room {
    let room = rooms.get(documentId);
    if (!room) {
      room = { updateStreams: new Set(), peers: new Map() };
      rooms.set(documentId, room);
    }
    return room;
  }

  function forgetIfEmpty(documentId: string, room: Room): void {
    if (room.updateStreams.size === 0 && room.peers.size === 0) rooms.delete(documentId);
  }

  /** The cursor's seq, when it was issued for this document's current incarnation and isn't beyond its position. */
  function seqOf(documentId: string, cursor: string): number {
    const match = cursorPattern.exec(cursor);
    const current = position.get(documentId) as { incarnation: string; seq: number } | undefined;
    if (!match || !current || match[1] !== current.incarnation || Number(match[2]) > current.seq) {
      throw new Refusal(400, "this cursor wasn't issued for the document's current incarnation");
    }
    return Number(match[2]);
  }

  /** Takes one write from the user's bucket, or refuses with 429 and the seconds until the bucket has one. */
  function takeWrite(user: User): void {
    const now = performance.now();
    const bucket = writeBuckets.get(user.id) ?? { tokens: limits.writeBurst, at: now };
    bucket.tokens = Math.min(limits.writeBurst, bucket.tokens + ((now - bucket.at) / 1000) * limits.writesPerSecond);
    bucket.at = now;
    writeBuckets.set(user.id, bucket);
    if (bucket.tokens < 1) throw new Refusal(429, "too many writes, slow down", Math.max(1, Math.ceil((1 - bucket.tokens) / limits.writesPerSecond)));
    bucket.tokens -= 1;
  }

  /** Refuses with 429 when the user has no room for another stream on this document. */
  function assertRoomForStream(user: User, documentId: string): void {
    const own = [...(openStreams.get(user.id)?.values() ?? [])];
    const onDocument = own.filter((stream) => stream.documentId === documentId).length;
    if (own.length >= limits.maxStreamsPerUser || onDocument >= limits.maxStreamsPerUserPerDocument) {
      throw new Refusal(429, "too many open streams", streamRetryAfterSeconds);
    }
  }

  function userOf(request: IncomingMessage): User {
    const header = request.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    const user = token === "" ? undefined : options.userFor(token);
    if (user === undefined) throw new Refusal(401, "sign in first");
    return user;
  }

  function accessTo(user: User, documentId: string, needed: "read" | "edit"): Access {
    const access = options.accessFor(user, documentId);
    if (access === "none") throw new Refusal(403, "no access to this document");
    if (needed === "edit" && access !== "edit") throw new Refusal(403, "read-only access");
    return access;
  }

  function broadcastPeer(room: Room, peer: Peer, event: "peer" | "leave"): void {
    const data =
      event === "leave"
        ? { peerId: peer.peerId }
        : { peerId: peer.peerId, actor: { kind: "user", id: peer.user.id } satisfies Actor, displayName: peer.user.name, state: peer.state, updatedAt: peer.updatedAt };
    for (const other of room.peers.values()) if (other !== peer) writeEvent(other.response, event, JSON.stringify(data));
  }

  function leave(room: Room, peer: Peer): void {
    if (peer.state !== null) broadcastPeer(room, peer, "leave");
    peer.state = null;
  }

  const stopSweep = clock.every(1000, () => {
    const now = clock.now();
    for (const room of rooms.values()) {
      for (const peer of room.peers.values()) if (peer.state !== null && now - peer.updatedAt > staleAfterMs) leave(room, peer);
    }
    // A bucket that has refilled holds nothing worth keeping.
    const refilled = performance.now();
    for (const [userId, bucket] of writeBuckets) {
      if (bucket.tokens + ((refilled - bucket.at) / 1000) * limits.writesPerSecond >= limits.writeBurst) writeBuckets.delete(userId);
    }
  });

  function openStream(request: IncomingMessage, response: ServerResponse, documentId: string, user: User, access: Access): void {
    const query = urlOf(request).searchParams;
    const kind = query.get("for");
    if (kind !== "updates" && kind !== "presence") throw new Refusal(400, "ask for=updates or for=presence");
    // A client that lost its network comes back before the server sees the old connection close, which can take many
    // minutes. It names the stream it lost, so that one doesn't count and its peer doesn't linger.
    const lost = openStreams.get(user.id)?.get(query.get("replaces") ?? "");
    if (lost?.documentId === documentId) lost.close();
    assertRoomForStream(user, documentId);
    const room = roomOf(documentId);
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    const peerId = randomUUID();
    writeEvent(response, "hello", JSON.stringify({ peerId, isReadOnly: access !== "edit", maxUpdateBytes }));
    const ping = setInterval(() => response.write(": ping\n\n"), 15_000);
    ping.unref();
    if (kind === "updates") {
      room.updateStreams.add(response);
    } else {
      const peer: Peer = { peerId, user, response, state: null, updatedAt: clock.now() };
      for (const other of room.peers.values()) {
        if (other.state !== null) {
          const data = { peerId: other.peerId, actor: { kind: "user", id: other.user.id }, displayName: other.user.name, state: other.state, updatedAt: other.updatedAt };
          writeEvent(response, "peer", JSON.stringify(data));
        }
      }
      room.peers.set(peerId, peer);
    }
    let isClosed = false;
    const close = (): void => {
      if (isClosed) return;
      isClosed = true;
      const own = openStreams.get(user.id);
      own?.delete(peerId);
      if (own?.size === 0) openStreams.delete(user.id);
      clearInterval(ping);
      room.updateStreams.delete(response);
      const peer = room.peers.get(peerId);
      if (peer) {
        // A closed stream is a peer gone: a crashed tab, a lost network. The others see it leave at once.
        leave(room, peer);
        room.peers.delete(peerId);
      }
      forgetIfEmpty(documentId, room);
      response.destroy();
    };
    response.on("close", close);
    const own = openStreams.get(user.id);
    if (own) own.set(peerId, { documentId, close });
    else openStreams.set(user.id, new Map([[peerId, { documentId, close }]]));
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = urlOf(request);
    const [root, documentId, resource, ...rest] = url.pathname.split("/").filter((part) => part !== "");
    if (root !== "documents" || documentId === undefined || resource === undefined || rest.length > 0) throw new Refusal(404, "no such route");
    if (!documentIdPattern.test(documentId)) throw new Refusal(400, "malformed document id");
    const user = userOf(request);
    const route = `${request.method} ${resource}`;

    if (route === "GET events") {
      const access = accessTo(user, documentId, "read");
      ensureDocument.run(documentId, randomUUID());
      return openStream(request, response, documentId, user, access);
    }

    if (route === "GET updates") {
      accessTo(user, documentId, "read");
      ensureDocument.run(documentId, randomUUID());
      const since = url.searchParams.get("since");
      // One read transaction, so the cursor check and the rows see the same state.
      database.exec("BEGIN");
      try {
        const current = position.get(documentId) as { incarnation: string; seq: number };
        const after = since === null ? 0 : seqOf(documentId, since);
        const page: string[] = [];
        let last = after;
        let size = 0;
        let hasMore = false;
        // Read row by row, so a page never holds more than its cap in memory.
        for (const row of updatesAfter.iterate(documentId, after, pageRows + 1) as Iterable<{ seq: number; bytes: Uint8Array }>) {
          if (page.length === pageRows || (page.length > 0 && size + row.bytes.length > pageBytes)) {
            hasMore = true;
            break;
          }
          page.push(toBase64(row.bytes));
          size += row.bytes.length;
          last = row.seq;
        }
        return send(response, 200, { updates: page, cursor: `${current.incarnation}:${last}`, hasMore });
      } finally {
        database.exec("COMMIT");
      }
    }

    if (route === "POST updates") {
      accessTo(user, documentId, "edit");
      takeWrite(user);
      const bytes = await bodyOf(request, maxUpdateBytes);
      ensureDocument.run(documentId, randomUUID());
      inTransaction(database, () => {
        const { seq } = nextSeq.get(documentId) as { seq: number };
        insertUpdate.run(documentId, seq, bytes);
      });
      // Committed, so it's saved: answer, then relay the bytes (without a cursor) to the open streams.
      const room = rooms.get(documentId);
      const data = toBase64(bytes);
      for (const stream of room?.updateStreams ?? []) writeEvent(stream, "update", data);
      return send(response, 204);
    }

    if (route === "POST compact") {
      accessTo(user, documentId, "edit");
      takeWrite(user);
      const merged = await bodyOf(request, maxCompactedBytes);
      const upTo = url.searchParams.get("upTo") ?? "";
      inTransaction(database, () => {
        const seq = seqOf(documentId, upTo);
        if (seq === 0) return;
        // Keep the replaced rows for the recovery window; a scheduled job deletes those older than 7 days.
        moveReplaced.run(clock.now(), documentId, seq);
        deleteReplaced.run(documentId, seq);
        insertUpdate.run(documentId, seq, merged);
      });
      return send(response, 204);
    }

    if (route === "POST presence") {
      accessTo(user, documentId, "read");
      takeWrite(user);
      const body = parseJson(new TextDecoder().decode(await bodyOf(request, maxPresenceStateBytes + 1024)));
      // Not JSON, too deep, or not `{ peerId, state }`: malformed, so 400 (`invalid`).
      if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Refusal(400, "a presence body is { peerId, state }");
      const { peerId, state } = body as { peerId?: unknown; state?: unknown };
      if (typeof peerId !== "string") throw new Refusal(400, "a presence body is { peerId, state }");
      const room = rooms.get(documentId);
      const peer = room?.peers.get(peerId);
      // A peer id is only good for the stream it was issued on, and only for that stream's user. Otherwise that stream
      // is gone (or was never this caller's): 410, which the adapter reports as `offline`; its new stream brings a new id.
      if (!room || !peer || peer.user.id !== user.id) throw new Refusal(410, "no open presence stream has this peer id");
      if (state === null) {
        leave(room, peer);
        return send(response, 204);
      }
      if (typeof state !== "object" || Array.isArray(state) || state === undefined) throw new Refusal(400, "a state is a JSON object");
      if (encoder.encode(JSON.stringify(state)).length > maxPresenceStateBytes) throw new Refusal(413, "presence state too large");
      peer.state = state;
      peer.updatedAt = clock.now();
      broadcastPeer(room, peer, "peer");
      return send(response, 204);
    }

    throw new Refusal(404, "no such route");
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const status = error instanceof Refusal ? error.status : 500;
      if (status === 500) console.error(error);
      response.setHeader("Connection", "close");
      if (error instanceof Refusal && error.retryAfterSeconds !== undefined) response.setHeader("Retry-After", String(error.retryAfterSeconds));
      send(response, status, { error: error instanceof Refusal ? error.message : "internal error" });
    });
  });
  server.on("close", () => {
    stopSweep();
    database.close();
  });
  return server;
}

/** The request target as a URL, or a 400 when it isn't one (for example `//`). */
function urlOf(request: IncomingMessage): URL {
  try {
    return new URL(request.url ?? "/", "http://localhost");
  } catch {
    throw new Refusal(400, "malformed request target");
  }
}

async function bodyOf(request: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  if (Number(request.headers["content-length"]) > maxBytes) throw new Refusal(413, "body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new Refusal(413, "body too large");
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** How much a stream may have waiting unsent before it is cut; its client reconnects and catches up with loadSince. */
const maxUnsentBytes = 8 * 1024 * 1024;

function writeEvent(response: ServerResponse, event: string, data: string): void {
  if (response.destroyed) return;
  // `data` is base64 or JSON.stringify output, so it holds no newline.
  response.write(`event: ${event}\ndata: ${data}\n\n`);
  if (response.writableLength > maxUnsentBytes) response.destroy();
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.statusCode = status;
  response.setHeader("Cache-Control", "no-store");
  if (body === undefined) {
    response.end();
    return;
  }
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(body));
}
