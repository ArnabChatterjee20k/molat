// A REST + Server-Sent Events backend for UpdateChannel and PresenceChannel, on SQLite.
// Updates are stored the way docs/backend/update-channel.md suggests: a row per document holding its incarnation and
// a counter, and one row per update, numbered under that row's lock. Live updates and presence go out over SSE.
// Swap SQLite for Postgres and the in-process fan-out for LISTEN/NOTIFY or Redis; the HTTP side stays the same.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";

/** Who a token belongs to: the actor the server stamps on presence, and the name it shows. */
export interface User {
  readonly actor: { readonly kind: "user" | "agent" | "system"; readonly id: string };
  readonly name: string;
}

export type Access = "edit" | "read" | "none";

/** The server's time, injected so tests can move it forward. */
export interface Clock {
  now(): number;
  every(ms: number, task: () => void): () => void;
}

export interface SseServerOptions {
  /** The SQLite file. */
  readonly databasePath: string;
  /** Bearer token → user. Replace with your own sign-in check. */
  readonly users: ReadonlyMap<string, User>;
  /** What `user` may do with `documentId`. Default: every signed-in user may edit. */
  access?(user: User, documentId: string): Access;
  /** Largest update `POST .../updates` accepts. Default 512 KiB. */
  readonly maxUpdateBytes?: number;
  /** Largest compacted update. Default 16 MiB. */
  readonly maxMergedBytes?: number;
  readonly clock?: Clock;
  /** Port to listen on; 0 (the default) picks a free one. */
  readonly port?: number;
}

export interface SseServer {
  readonly url: string;
  /** Stops at once, dropping connections, the way a crash would. Every acknowledged update is committed. */
  crash(): Promise<void>;
  /** An operator's backup of one document. `restore` puts it back and starts a new incarnation. */
  backup(documentId: string): { restore(): void };
}

/** Presence: the largest state, how long a silent peer stays, and how often the sweep runs. */
const maxPresenceStateBytes = 4096;
const staleAfterMs = 30_000;
const sweepEveryMs = 1000;
const documentIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const cursorPattern = /^([A-Za-z0-9_-]{16}):(\d{1,15})$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Stream {
  readonly response: ServerResponse;
  readonly documentId: string;
  readonly topic: "updates" | "presence";
  readonly peerId: string;
  readonly user: User;
}

interface Peer {
  readonly peerId: string;
  readonly actor: User["actor"];
  readonly isVerified: true;
  readonly displayName: string;
  state: unknown;
  updatedAt: number;
  /** The highest publish number seen, so a late request never replaces a newer state. */
  sequence: number;
}

export async function startSseServer(options: SseServerOptions): Promise<SseServer> {
  const maxUpdateBytes = options.maxUpdateBytes ?? 512 * 1024;
  const maxMergedBytes = options.maxMergedBytes ?? 16 * 1024 * 1024;
  const accessFor = options.access ?? (() => "edit" as const);
  const clock: Clock = options.clock ?? {
    now: () => Date.now(),
    every(ms, task) {
      const timer = setInterval(task, ms);
      timer.unref();
      return () => clearInterval(timer);
    },
  };

  const db = new DatabaseSync(options.databasePath);
  db.exec(`
    pragma journal_mode = wal;
    pragma synchronous = full;
    create table if not exists documents (id text primary key, incarnation text not null, seq integer not null);
    create table if not exists updates (document_id text not null, seq integer not null, bytes blob not null, primary key (document_id, seq));
    create table if not exists replaced_updates (document_id text not null, seq integer not null, bytes blob not null, replaced_at integer not null);
  `);
  const newIncarnation = () => randomBytes(12).toString("base64url");
  const statements = {
    ensure: db.prepare("insert into documents (id, incarnation, seq) values (?, ?, 0) on conflict (id) do nothing"),
    row: db.prepare("select incarnation, seq from documents where id = ?"),
    next: db.prepare("update documents set seq = seq + 1 where id = ? returning seq"),
    insert: db.prepare("insert into updates (document_id, seq, bytes) values (?, ?, ?)"),
    since: db.prepare("select seq, bytes from updates where document_id = ? and seq > ? order by seq"),
    replace: db.prepare("insert into replaced_updates (document_id, seq, bytes, replaced_at) select document_id, seq, bytes, ? from updates where document_id = ? and seq <= ?"),
    removeCovered: db.prepare("delete from updates where document_id = ? and seq <= ?"),
    all: db.prepare("select seq, bytes from updates where document_id = ?"),
    removeAll: db.prepare("delete from updates where document_id = ?"),
    restore: db.prepare("update documents set incarnation = ?, seq = ? where id = ?"),
  };

  /** Runs `work` in one write transaction: SQLite takes the database lock at `begin immediate`. */
  function transaction<T>(work: () => T): T {
    db.exec("begin immediate");
    try {
      const result = work();
      db.exec("commit");
      return result;
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  function documentRow(documentId: string): { incarnation: string; seq: number } {
    statements.ensure.run(documentId, newIncarnation());
    const row = statements.row.get(documentId) as { incarnation: string; seq: number };
    return { incarnation: row.incarnation, seq: Number(row.seq) };
  }

  /** The `seq` a cursor stands for, or `invalid` (400) when this server didn't issue it for the current incarnation. */
  function seqOf(cursor: string | null, row: { incarnation: string; seq: number }): number {
    if (cursor === null) return 0;
    const match = cursorPattern.exec(cursor);
    const seq = match ? Number(match[2]) : Number.NaN;
    if (!match || match[1] !== row.incarnation || seq > row.seq) throw new HttpError(400, "a cursor this server didn't issue for this document");
    return seq;
  }

  const streams = new Set<Stream>();
  const rooms = new Map<string, Map<string, Peer>>();

  function broadcast(documentId: string, topic: Stream["topic"], event: string, data: string): void {
    for (const stream of streams) {
      if (stream.documentId === documentId && stream.topic === topic) stream.response.write(`event: ${event}\ndata: ${data}\n\n`);
    }
  }

  function broadcastPeers(documentId: string): void {
    const peers = [...(rooms.get(documentId)?.values() ?? [])].map(({ sequence: _, ...peer }) => peer);
    broadcast(documentId, "presence", "peers", JSON.stringify(peers));
  }

  function leave(documentId: string, peerId: string): void {
    const room = rooms.get(documentId);
    if (room?.delete(peerId)) broadcastPeers(documentId);
    if (room?.size === 0) rooms.delete(documentId);
  }

  const stopSweep = clock.every(sweepEveryMs, () => {
    for (const [documentId, room] of rooms) {
      const before = room.size;
      for (const [peerId, peer] of room) if (clock.now() - peer.updatedAt > staleAfterMs) room.delete(peerId);
      if (room.size !== before) broadcastPeers(documentId);
    }
  });

  function userOf(request: IncomingMessage): User {
    const header = request.headers.authorization ?? "";
    const user = header.startsWith("Bearer ") ? options.users.get(header.slice(7)) : undefined;
    if (!user) throw new HttpError(401, "no valid credentials");
    return user;
  }

  function requireAccess(user: User, documentId: string, needs: "read" | "edit"): Access {
    const access = accessFor(user, documentId);
    if (access === "none") throw new HttpError(403, "no access to this document");
    if (needs === "edit" && access === "read") throw new HttpError(403, "read access only");
    return access;
  }

  async function bodyOf(request: IncomingMessage, cap: number): Promise<Buffer> {
    const declared = Number(request.headers["content-length"]);
    if (declared > cap) throw new HttpError(413, "body over the size limit");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.byteLength;
      if (size > cap) throw new HttpError(413, "body over the size limit");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async function jsonBodyOf(request: IncomingMessage, cap: number): Promise<Record<string, unknown>> {
    const body = await bodyOf(request, cap);
    try {
      const value: unknown = JSON.parse(body.toString("utf8"));
      if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // Answered below.
    }
    throw new HttpError(400, "the body is not a JSON object");
  }

  function openStream(request: IncomingMessage, response: ServerResponse, user: User, documentId: string, topic: Stream["topic"]): void {
    const access = requireAccess(user, documentId, "read");
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const stream: Stream = { response, documentId, topic, peerId: randomUUID(), user };
    streams.add(stream);
    const hello = { peerId: stream.peerId, isReadOnly: access === "read", maxUpdateBytes };
    response.write(`event: hello\ndata: ${JSON.stringify(hello)}\n\n`);
    if (topic === "presence") broadcastPeers(documentId);
    // Keeps proxies from closing a quiet stream.
    const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
    heartbeat.unref();
    request.on("close", () => {
      clearInterval(heartbeat);
      streams.delete(stream);
      if (topic === "presence") leave(documentId, stream.peerId);
    });
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const match = /^\/documents\/([^/]+)\/(events|updates|compact|presence)$/.exec(url.pathname);
    const documentId = match ? decodeURIComponent(match[1]!) : "";
    if (!match || !documentIdPattern.test(documentId)) throw new HttpError(404, "no such route");
    const user = userOf(request);
    const route = `${request.method} ${match[2]}`;

    if (route === "GET events") {
      const topic = url.searchParams.get("topic");
      if (topic !== "updates" && topic !== "presence") throw new HttpError(400, "topic must be updates or presence");
      return openStream(request, response, user, documentId, topic);
    }

    if (route === "POST updates") {
      requireAccess(user, documentId, "edit");
      const bytes = await bodyOf(request, maxUpdateBytes);
      if (bytes.byteLength === 0) throw new HttpError(400, "an empty update");
      // Numbered under the document row's lock, so updates commit in seq order and no cursor skips one.
      transaction(() => {
        documentRow(documentId);
        const { seq } = statements.next.get(documentId) as { seq: number };
        statements.insert.run(documentId, seq, bytes);
      });
      send(response, 204);
      broadcast(documentId, "updates", "update", bytes.toString("base64"));
      return;
    }

    if (route === "GET updates") {
      requireAccess(user, documentId, "read");
      const since = url.searchParams.get("since");
      // One read transaction, so the rows and the cursor come from the same moment.
      const { updates, cursor } = transaction(() => {
        const row = documentRow(documentId);
        const after = seqOf(since, row);
        const rows = statements.since.all(documentId, after) as { seq: number; bytes: Uint8Array }[];
        const last = rows.length > 0 ? Number(rows[rows.length - 1]!.seq) : after;
        return { updates: rows.map((stored) => Buffer.from(stored.bytes).toString("base64")), cursor: `${row.incarnation}:${last}` };
      });
      return send(response, 200, { updates, cursor });
    }

    if (route === "POST compact") {
      requireAccess(user, documentId, "edit");
      const body = await jsonBodyOf(request, Math.ceil((maxMergedBytes * 4) / 3) + 1024);
      if (typeof body.merged !== "string" || typeof body.upTo !== "string") throw new HttpError(400, "compact needs merged and upTo");
      const merged = Buffer.from(body.merged, "base64");
      const upTo = body.upTo;
      transaction(() => {
        const row = documentRow(documentId);
        const seq = seqOf(upTo, row);
        // Kept for the recovery window; a scheduled job deletes rows older than replacedUpdateRetentionMs.
        statements.replace.run(Date.now(), documentId, seq);
        statements.removeCovered.run(documentId, seq);
        statements.insert.run(documentId, seq, merged);
      });
      return send(response, 204);
    }

    if (route === "POST presence") {
      requireAccess(user, documentId, "read");
      const body = await jsonBodyOf(request, 4 * maxPresenceStateBytes);
      const { peerId, sequence, state } = body;
      const stream = [...streams].find((candidate) => candidate.peerId === peerId && candidate.topic === "presence");
      // A peer id is only good on the document, and for the user, whose stream it came from.
      if (!stream || stream.documentId !== documentId || stream.user !== user) throw new HttpError(403, "not this client's peer");
      if (typeof sequence !== "number" || !Number.isSafeInteger(sequence)) throw new HttpError(400, "presence needs a sequence number");
      if (state !== null && (typeof state !== "object" || Array.isArray(state))) throw new HttpError(400, "a state is a JSON object or null");
      if (state !== null && Buffer.byteLength(JSON.stringify(state)) > maxPresenceStateBytes) throw new HttpError(413, "presence state over the cap");
      let room = rooms.get(documentId);
      const known = room?.get(stream.peerId);
      if (known && sequence <= known.sequence) return send(response, 204);
      if (state === null) {
        leave(documentId, stream.peerId);
        return send(response, 204);
      }
      if (!room) rooms.set(documentId, (room = new Map()));
      room.set(stream.peerId, {
        peerId: stream.peerId,
        actor: user.actor,
        isVerified: true,
        displayName: user.name,
        state,
        updatedAt: clock.now(),
        sequence,
      });
      send(response, 204);
      broadcastPeers(documentId);
      return;
    }

    throw new HttpError(405, "method not allowed");
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error);
      send(response, status, { error: error instanceof HttpError ? error.message : "internal error" });
      if (!request.complete) request.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    crash: () =>
      new Promise<void>((resolve) => {
        stopSweep();
        server.closeAllConnections();
        server.close(() => {
          db.close();
          resolve();
        });
      }),
    backup(documentId) {
      const row = documentRow(documentId);
      const rows = (statements.all.all(documentId) as { seq: number; bytes: Uint8Array }[]).map((stored) => ({ seq: Number(stored.seq), bytes: Buffer.from(stored.bytes) }));
      return {
        restore() {
          transaction(() => {
            statements.removeAll.run(documentId);
            for (const stored of rows) statements.insert.run(documentId, stored.seq, stored.bytes);
            // A new incarnation, so every cursor from before the restore is refused and its holder re-sends.
            statements.restore.run(newIncarnation(), row.seq, documentId);
          });
        },
      };
    },
  };
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  if (response.headersSent) return;
  if (body === undefined) {
    response.writeHead(status).end();
    return;
  }
  response.writeHead(status, { "content-type": "application/json", connection: status >= 400 ? "close" : "keep-alive" });
  response.end(JSON.stringify(body));
}
