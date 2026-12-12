import { createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { Authorization, Authorize } from "./auth.ts";
import type { DocumentStore } from "./document-store.ts";
import { logEvent } from "./log.ts";
import { countRejection, createMetrics, renderMetrics, type Metrics } from "./metrics.ts";
import { closeCode, Room, type Peer, type RoomOptions } from "./room.ts";
import { createImageRoute, renderImageMetrics, type ImageRouteOptions } from "./image.ts";
import { clientAddress, createUnfurlRoute, renderUnfurlMetrics, type UnfurlRouteOptions } from "./unfurl.ts";

/** Document ids are used in object keys and URLs, so they are kept to a safe alphabet. */
export const documentIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

export interface CollabServerOptions extends RoomOptions {
  store: DocumentStore;
  authorize: Authorize;
  /** Largest WebSocket message a client may send; larger ones close the connection with 1009. */
  maxMessageBytes: number;
  /** How often idle connections are pinged; a connection that misses one pong is dropped. */
  heartbeatIntervalMs?: number;
  /** Serves GET /unfurl with these settings when set. Callers authenticate like WebSocket clients. */
  unfurl?: Omit<UnfurlRouteOptions, "authorize" | "isDocumentId">;
  /** Serves GET /image with these settings when set: provider images, and images /unfurl answered with. */
  images?: ImageRouteOptions;
  /** How many proxies in front of the server append to X-Forwarded-For. 0 (the default) trusts none. */
  trustedProxies?: number;
}

export interface CollabServer {
  readonly http: Server;
  readonly metrics: Metrics;
  listen(port: number, host?: string): Promise<AddressInfo>;
  /** Stops accepting connections, closes every client with 1012, flushes and snapshots every open document. */
  close(): Promise<void>;
}

/** A loaded (or loading) document and how many connections hold it. */
interface RoomEntry {
  readonly documentId: string;
  readonly room: Promise<Room>;
  holders: number;
}

const serverRestartCode = 1012;
/** How long shutdown waits for clients to finish the close handshake before dropping them. */
const shutdownGraceMs = 2000;
/** How long shutdown keeps retrying to save open documents; below compose's 30 s stop_grace_period. */
const shutdownSaveMs = 20_000;
const maxMessagesWhileLoading = 100;
/** A client this far behind on reading is dropped instead of buffering without bound. */
const maxBufferedBytes = 64 * 1024 * 1024;

/**
 * The collaboration server: WebSocket rooms at /collab/<documentId>, plus /healthz, /readyz and /metrics,
 * GET /unfurl?doc=<documentId>&url=<page> when `unfurl` is set, and GET /image?url=<image> when `images` is set.
 * Clients authenticate with `Authorization: Bearer <token>` or `?token=<token>`.
 */
export function createCollabServer(options: CollabServerOptions): CollabServer {
  const { store, authorize, maxMessageBytes } = options;
  const roomOptions: RoomOptions = { flushIntervalMs: options.flushIntervalMs, compactAfterUpdates: options.compactAfterUpdates };
  const metrics = createMetrics();
  const rooms = new Map<string, RoomEntry>();
  /** Rooms whose last client left, still saving; a new load of the same document waits for them. */
  const closingRooms = new Map<string, { entry: RoomEntry; done: Promise<void> }>();
  const connections = new Set<WebSocket>();
  const answeredPing = new WeakMap<WebSocket, boolean>();
  let isShuttingDown = false;

  const images = options.images === undefined ? null : createImageRoute(options.images);
  const unfurl =
    options.unfurl === undefined
      ? null
      : createUnfurlRoute({
          ...options.unfurl,
          authorize,
          isDocumentId: (id) => documentIdPattern.test(id),
          onAnswer: (data) => {
            images?.allow(data);
            options.unfurl?.onAnswer?.(data);
          },
        });
  const trustedProxies = options.trustedProxies ?? 0;

  const wss = new WebSocketServer({ noServer: true, maxPayload: maxMessageBytes, perMessageDeflate: false });
  const http = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/unfurl" && unfurl !== null) {
      const address = clientAddress(request.socket.remoteAddress, request.headers["x-forwarded-for"], trustedProxies);
      const gone = whenGone(response);
      unfurl
        .handle({ method: request.method ?? "GET", url: request.url ?? "/", authorization: request.headers.authorization, address }, gone)
        .then(
          (answer) => {
            if (!response.destroyed) response.writeHead(answer.status, answer.headers).end(answer.body);
          },
          (error: unknown) => {
            logEvent("error", "unfurl.failed", { error });
            if (!response.headersSent) response.writeHead(500).end();
          },
        );
    } else if (path === "/image" && images !== null) {
      const address = clientAddress(request.socket.remoteAddress, request.headers["x-forwarded-for"], trustedProxies);
      const gone = whenGone(response);
      images.handle({ method: request.method ?? "GET", url: request.url ?? "/", address }, gone).then(
        (answer) => {
          if (!response.destroyed) response.writeHead(answer.status, answer.headers).end(answer.body);
        },
        (error: unknown) => {
          logEvent("error", "image.failed", { error });
          if (!response.headersSent) response.writeHead(500).end();
        },
      );
    } else if (request.method !== "GET") {
      response.writeHead(405).end();
    } else if (path === "/healthz") {
      response.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
    } else if (path === "/readyz") {
      void readiness().then((isReady) =>
        response.writeHead(isReady ? 200 : 503, { "content-type": "text/plain" }).end(isReady ? "ready\n" : "not ready\n"),
      );
    } else if (path === "/metrics") {
      const routes = (unfurl === null ? "" : renderUnfurlMetrics(unfurl.results)) + (images === null ? "" : renderImageMetrics(images.results));
      response
        .writeHead(200, { "content-type": "text/plain; version=0.0.4" })
        .end(renderMetrics(metrics, { rooms: rooms.size, connections: connections.size }) + routes);
    } else {
      response.writeHead(404).end();
    }
  });
  http.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    handleUpgrade(request, socket, head).catch((error: unknown) => {
      logEvent("error", "connection.upgrade_failed", { error });
      refuseUpgrade(socket, 500);
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of connections) {
      if (answeredPing.get(ws) === false) {
        ws.terminate();
        continue;
      }
      answeredPing.set(ws, false);
      ws.ping();
    }
  }, options.heartbeatIntervalMs ?? 30_000);
  heartbeat.unref();

  /** Resolves when every connection has closed, or after `timeoutMs`. */
  async function connectionsClosed(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (connections.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  }

  async function readiness(): Promise<boolean> {
    return !isShuttingDown && (await store.isReady().catch(() => false));
  }

  async function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (isShuttingDown) return refuseUpgrade(socket, 503);
    const url = new URL(request.url ?? "/", "http://localhost");
    const documentId = /^\/collab\/([^/]+)$/.exec(url.pathname)?.[1];
    if (!documentId || !documentIdPattern.test(documentId)) return refuseUpgrade(socket, 404);
    const token = bearerToken(request.headers.authorization) ?? url.searchParams.get("token");
    if (!token) return refuseUpgrade(socket, 401);
    const authorization = await authorize(token, documentId);
    if (!authorization || isExpired(authorization)) return refuseUpgrade(socket, 401);
    if (isShuttingDown) return refuseUpgrade(socket, 503);
    if (socket.destroyed) return;
    wss.handleUpgrade(request, socket, head, (ws) => void serveConnection(ws, documentId, authorization));
  }

  function refuseUpgrade(socket: Duplex, status: number): void {
    metrics.connectionsRefused += 1;
    if (socket.destroyed) return;
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  async function serveConnection(ws: WebSocket, documentId: string, authorization: Authorization): Promise<void> {
    connections.add(ws);
    answeredPing.set(ws, true);
    ws.on("pong", () => answeredPing.set(ws, true));
    ws.on("error", (error) => logEvent("warn", "connection.error", { documentId, error }));
    const peer: Peer = {
      authorization,
      send(message) {
        if (ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > maxBufferedBytes) return void ws.terminate();
        ws.send(message);
      },
      close(code, reason) {
        ws.close(code, reason);
      },
    };
    const stopExpiryTimer = onExpiry(authorization, () => ws.close(closeCode.authorizationExpired, "authorization expired"));
    const entry = enterRoom(documentId);
    let room: Room | undefined;
    let isOpen = true;
    const waiting: Uint8Array[] = [];

    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        countRejection(metrics, "text-message");
        return ws.close(closeCode.malformedMessage, "binary messages only");
      }
      if (isExpired(authorization)) {
        countRejection(metrics, "authorization-expired");
        return ws.close(closeCode.authorizationExpired, "authorization expired");
      }
      const message = data as Buffer;
      if (room) return room.receive(peer, message);
      if (waiting.length >= maxMessagesWhileLoading) {
        countRejection(metrics, "too-many-messages");
        return ws.close(1008, "too many messages before sync");
      }
      waiting.push(message);
    });
    ws.on("close", () => {
      isOpen = false;
      stopExpiryTimer();
      connections.delete(ws);
      room?.leave(peer);
      releaseRoom(entry);
    });

    try {
      room = await entry.room;
    } catch (error) {
      logEvent("error", "document.load_failed", { documentId, error });
      ws.close(1011, "document unavailable");
      return;
    }
    if (!isOpen) return;
    if (isShuttingDown) return void ws.close(serverRestartCode, "server restarting");
    room.join(peer);
    for (const message of waiting.splice(0)) room.receive(peer, message);
  }

  function enterRoom(documentId: string): RoomEntry {
    const existing = rooms.get(documentId);
    if (existing) {
      existing.holders += 1;
      return existing;
    }
    const previousClose = closingRooms.get(documentId)?.done ?? Promise.resolve();
    const entry: RoomEntry = {
      documentId,
      holders: 1,
      room: previousClose.then(() => Room.load(documentId, store, roomOptions, metrics)),
    };
    entry.room.catch(() => {
      if (rooms.get(documentId) === entry) rooms.delete(documentId);
    });
    rooms.set(documentId, entry);
    return entry;
  }

  function releaseRoom(entry: RoomEntry): void {
    entry.holders -= 1;
    if (entry.holders > 0 || rooms.get(entry.documentId) !== entry) return;
    rooms.delete(entry.documentId);
    closeRoom(entry);
  }

  function closeRoom(entry: RoomEntry, deadline?: number): Promise<void> {
    const done = entry.room
      .then((room) => room.close(deadline))
      .catch((error: unknown) => logEvent("error", "document.close_failed", { documentId: entry.documentId, error }))
      .finally(() => {
        if (closingRooms.get(entry.documentId)?.done === done) closingRooms.delete(entry.documentId);
      });
    closingRooms.set(entry.documentId, { entry, done });
    return done;
  }

  return {
    http,
    metrics,
    listen(port, host) {
      return new Promise((resolve, reject) => {
        http.once("error", reject);
        http.listen(port, host, () => {
          http.off("error", reject);
          resolve(http.address() as AddressInfo);
        });
      });
    },
    async close() {
      if (isShuttingDown) return;
      isShuttingDown = true;
      clearInterval(heartbeat);
      for (const ws of connections) ws.close(serverRestartCode, "server restarting");
      // Rooms already closing keep retrying their flush; shutdown gives them all the same deadline.
      const deadline = Date.now() + shutdownSaveMs;
      const closing = [...rooms.values(), ...[...closingRooms.values()].map(({ entry }) => entry)];
      rooms.clear();
      await Promise.all([...closing.map((entry) => closeRoom(entry, deadline)), connectionsClosed(shutdownGraceMs)]);
      for (const ws of connections) ws.terminate();
      wss.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function bearerToken(header: string | undefined): string | null {
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return match?.[1] ?? null;
}

/** Calls `expire` once `authorization` expires, even past setTimeout's ~24.8-day limit. Returns a cancel function. */
export function onExpiry(authorization: Authorization, expire: () => void, maxDelayMs = 2 ** 31 - 1): () => void {
  const { expiresAt } = authorization;
  if (expiresAt === undefined) return () => {};
  let timer: NodeJS.Timeout;
  const arm = () => {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) return expire();
    timer = setTimeout(arm, Math.min(remaining, maxDelayMs));
  };
  arm();
  return () => clearTimeout(timer);
}

function isExpired(authorization: Authorization): boolean {
  return authorization.expiresAt !== undefined && Date.now() >= authorization.expiresAt;
}

/** Aborts when the client goes away before the answer is written, so work done only for it can be dropped. */
function whenGone(response: ServerResponse): AbortSignal {
  const gone = new AbortController();
  response.on("close", () => {
    if (!response.writableFinished) gone.abort();
  });
  return gone.signal;
}
