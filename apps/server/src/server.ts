import { timingSafeEqual } from "node:crypto";
import { createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import * as Y from "yjs";
import { WebSocketServer, type WebSocket } from "ws";
import type { Authorization, Authorize } from "./auth.ts";
import type { DocumentStore } from "./document-store.ts";
import { logEvent } from "./log.ts";
import { countLimitHit, countRejection, createMetrics, renderMetrics, type Metrics } from "./metrics.ts";
import { defaultLimits, TokenBucket, type Rate } from "./limits.ts";
import { createChartUrls, type ChartUrlOptions } from "./chart-urls.ts";
import { createMcpRoute, type McpOptions } from "./mcp.ts";
import { readBody } from "./read-body.ts";
import { closeCode, Room, savedSubprotocol, type Peer, type RoomOptions } from "./room.ts";
import { assetPath, createAssetRoute, type AssetOptions } from "./assets.ts";
import { createImageRoute, renderImageMetrics, type ImageRouteOptions } from "./image.ts";
import { clientAddress, createUnfurlRoute, renderUnfurlMetrics, type UnfurlRouteOptions } from "./unfurl.ts";
import { createSlidesExportRoute, slidesExportPath, type SlidesExportOptions } from "./slides-export.ts";

/** Document ids are used in object keys and URLs, so they are kept to a safe alphabet. */
export const documentIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

export interface CollabServerOptions extends RoomOptions {
  store: DocumentStore;
  authorize: Authorize;
  /** Largest WebSocket message a client may send; larger ones close the connection with 1009. */
  maxMessageBytes: number;
  /** How often idle connections are pinged; a connection that misses one pong is dropped. */
  heartbeatIntervalMs?: number;
  /** Messages one connection may send. Past it the connection is closed with 4429. Default `defaultLimits.messageRate`. */
  messageRate?: Rate;
  /** Message bytes one connection may send. Past it the connection is closed with 4429. Default `defaultLimits.byteRate`. */
  byteRate?: Rate;
  /**
   * Sync replies computed from the document, per actor across its connections. Past it the actor's clients get the
   * room's cached full state instead. Default `defaultLimits.syncRequestRate`.
   */
  syncRequestRate?: Rate;
  /** The same per document, across actors. Default `defaultLimits.roomSyncRequestRate`. */
  roomSyncRequestRate?: Rate;
  /** Shortest time between two encodes of a whole document for sync replies, per document. Default 250 ms. */
  encodeIntervalMs?: number;
  /**
   * How long a document stays loaded after its last connection leaves, so reconnecting doesn't reload it (an
   * O(document) read and decode) each time. 0 closes it at once. Default 5 s.
   */
  roomIdleMs?: number;
  /** Most documents kept loaded with no connection, across the server; past it the longest idle closes. Default 1000. */
  maxIdleRooms?: number;
  /** Open connections one actor may hold on this server. Past it a new one is closed with 4429. */
  maxConnectionsPerActor?: number;
  /** When set, /metrics answers only requests with `Authorization: Bearer <metricsToken>`. */
  metricsToken?: string;
  /** Serves GET /unfurl with these settings when set. Callers authenticate like WebSocket clients. */
  unfurl?: Omit<UnfurlRouteOptions, "authorize" | "isDocumentId">;
  /** Serves GET /image with these settings when set: provider images, and images /unfurl answered with. */
  images?: ImageRouteOptions;
  /**
   * Serves `POST /mcp/<documentId>` when set: an MCP endpoint for agents to read, search and edit a document through
   * the engine's agent operations. Callers authenticate like WebSocket clients. See docs/connect-an-agent.md.
   */
  mcp?: McpOptions;
  /**
   * Charts may follow CSV at a public address when set: the MCP chart tools take `source: { url }`, and one timer fetches
   * the addresses again while their document is open. Without it, the server makes no such requests and those charts keep their data.
   */
  chartUrls?: ChartUrlOptions;
  /**
   * Serves `POST /assets/<documentId>` (an image upload, for callers with edit access) and
   * `GET /assets/<documentId>/<name>` (the stored image) when set. `DELETE` on that address takes back a recent upload the document doesn't use. See docs/backend/optional-stores.md.
   */
  assets?: AssetOptions;
  /**
   * Serves `GET /export/<documentId>/slides.pptx` when set: the live document as a PowerPoint deck, for callers with
   * read access. Optional `headingLevel` (1 to 6) and `notesType` query parameters split it as the presentation element does.
   */
  slidesExport?: SlidesExportOptions;
  /** How many proxies in front of the server append to X-Forwarded-For. 0 (the default) trusts none. */
  trustedProxies?: number;
  /** Accept the deprecated `?token=` query parameter. Default true, until clients send the token as a subprotocol. */
  acceptQueryToken?: boolean;
  /** How often each open connection is authorized again, in ms; 0 turns it off. Default 60 s. */
  reauthorizeIntervalMs?: number;
  /** How long one re-authorization may take before it counts as failed. Default the interval, at most 10 s. */
  reauthorizeTimeoutMs?: number;
  /**
   * How long a connection stays open while its re-authorization keeps failing (the auth backend is down), counted
   * from its last successful check; past it the connection is closed with 4401. 0 keeps it open. Default 15 min.
   */
  reauthorizeMaxStaleMs?: number;
  /**
   * When set, `POST /admin/reauthorize`, `GET /admin/documents/<id>/restore-points` and
   * `POST /admin/documents/<id>/restore` are served to requests with `Authorization: Bearer <adminToken>`.
   */
  adminToken?: string;
  /** Write a snapshot of an edited document at least this often, so restore points keep up. Default none. */
  snapshotIntervalMs?: number;
}

/** Which open connections `reauthorize` checks. Absent fields match every connection. */
export interface ConnectionFilter {
  actor?: string;
  documentId?: string;
}

/** How long a closed connection may take to answer the close frame before its socket is destroyed. */
const closeGraceMs = 2000;
/** Re-authorizations one `reauthorize` call runs at once, so a broad filter doesn't flood the auth backend. */
const maxConcurrentChecks = 32;

export interface CollabServer {
  readonly http: Server;
  readonly metrics: Metrics;
  listen(port: number, host?: string): Promise<AddressInfo>;
  /**
   * Runs `authorize` again for the open connections that match, now. A refused one is closed with 4401
   * "authorization revoked"; a changed role applies to the next message. Call it after revoking access.
   */
  reauthorize(filter?: ConnectionFilter): Promise<{ checked: number; revoked: number }>;
  /** Stops accepting connections, closes every client with 1012, flushes and snapshots every open document. */
  close(): Promise<void>;
}

/** The subprotocol molat clients offer; the token rides along as `molat.token.<token>`, and is never echoed back. */
export const subprotocol = "molat";
const tokenProtocolPrefix = "molat.token.";
/** Largest body `POST /admin/reauthorize` reads. */
const maxAdminBodyBytes = 4096;

/** An open connection, as re-authorization sees it. */
interface Session {
  readonly documentId: string;
  readonly actor: string;
  reauthorize(): Promise<"kept" | "revoked" | "failed">;
}

/** A loaded (or loading) document and how many connections hold it. */
interface RoomEntry {
  readonly documentId: string;
  readonly room: Promise<Room>;
  /** `room`, once it is loaded. */
  loaded?: Room;
  holders: number;
  /** Set while the room has no connection: it closes when this fires, unless a connection comes back first. */
  idleTimer?: NodeJS.Timeout;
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
 * GET /unfurl?doc=<documentId>&url=<page> when `unfurl` is set, GET /image?url=<image> when `images` is set,
 * POST /mcp/<documentId> when `mcp` is set, and GET /export/<documentId>/slides.pptx when `slidesExport` is set.
 * Clients authenticate with `Authorization: Bearer <token>` or `?token=<token>`.
 */
export function createCollabServer(options: CollabServerOptions): CollabServer {
  const { store, authorize, maxMessageBytes } = options;
  const roomOptions: RoomOptions = {
    flushIntervalMs: options.flushIntervalMs,
    compactAfterUpdates: options.compactAfterUpdates,
    maxDocumentBytes: options.maxDocumentBytes ?? defaultLimits.maxDocumentBytes,
    syncRequestRate: options.roomSyncRequestRate ?? defaultLimits.roomSyncRequestRate,
    ...(options.encodeIntervalMs === undefined ? {} : { encodeIntervalMs: options.encodeIntervalMs }),
    ...(options.snapshotIntervalMs === undefined ? {} : { snapshotIntervalMs: options.snapshotIntervalMs }),
  };
  const messageRate = options.messageRate ?? defaultLimits.messageRate;
  const byteRate = options.byteRate ?? defaultLimits.byteRate;
  const maxConnectionsPerActor = options.maxConnectionsPerActor ?? defaultLimits.maxConnectionsPerActor;
  const syncRequestRate = options.syncRequestRate ?? defaultLimits.syncRequestRate;
  const roomIdleMs = options.roomIdleMs ?? 5000;
  const maxIdleRooms = options.maxIdleRooms ?? 1000;
  /** Rooms with no connection, waiting out roomIdleMs, longest idle first. */
  const idleRooms = new Set<RoomEntry>();
  if (byteRate.burst < maxMessageBytes) {
    throw new Error(`byteRate.burst (${byteRate.burst}) must be at least maxMessageBytes (${maxMessageBytes}), or the largest messages are always refused`);
  }
  const metricsToken = options.metricsToken ? Buffer.from(options.metricsToken) : undefined;
  /**
   * Per actor, across documents: its open connections, its budget of computed sync replies, and the bytes of the
   * replies it asked for, which a reconnect doesn't refill. An entry goes once the actor has no connection and both
   * budgets are full again.
   */
  const actors = new Map<string, { connections: number; syncRequests: TokenBucket; replyBytes: TokenBucket }>();
  const forgetActor = (actor: string) => {
    const state = actors.get(actor);
    if (state && state.connections === 0 && state.syncRequests.isFull() && state.replyBytes.isFull()) actors.delete(actor);
  };
  const acceptQueryToken = options.acceptQueryToken ?? true;
  const reauthorizeIntervalMs = options.reauthorizeIntervalMs ?? 60_000;
  const reauthorizeTimeoutMs = options.reauthorizeTimeoutMs ?? Math.min(reauthorizeIntervalMs || 10_000, 10_000);
  const reauthorizeMaxStaleMs = options.reauthorizeMaxStaleMs ?? 15 * 60_000;
  const adminToken = options.adminToken ? Buffer.from(options.adminToken) : undefined;
  const sessions = new Map<WebSocket, Session>();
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
  const isOpen = (entry: RoomEntry | undefined): entry is RoomEntry & { loaded: Room } => entry?.loaded !== undefined && entry.holders > 0;
  const chartUrls =
    options.chartUrls === undefined
      ? null
      : createChartUrls({
          ...options.chartUrls,
          openRooms: () => [...rooms.values()].filter(isOpen).map(({ loaded }) => loaded),
          isOpen: (room) => {
            const entry = rooms.get(room.documentId);
            return isOpen(entry) && entry.loaded === room;
          },
        });
  const mcp =
    options.mcp === undefined
      ? null
      : createMcpRoute({
          ...options.mcp,
          authorize,
          isDocumentId: (id) => documentIdPattern.test(id),
          openRoom: (documentId) => {
            if (isShuttingDown) return null;
            const entry = enterRoom(documentId);
            return { room: entry.room, release: () => releaseRoom(entry) };
          },
          ...(chartUrls === null ? {} : { chartUrls }),
          onRateLimited: () => countLimitHit(metrics, "mcp-requests"),
          onDocumentRead: () => (metrics.documentReads += 1),
        });
  const assets =
    options.assets === undefined
      ? null
      : createAssetRoute({
          ...options.assets,
          authorize,
          isDocumentId: (id) => documentIdPattern.test(id),
          documentHolds: async (documentId, text) => {
            if (isShuttingDown) return null;
            const entry = enterRoom(documentId);
            try {
              return Buffer.from(Y.encodeStateAsUpdate((await entry.room).doc)).includes(text);
            } catch {
              return null;
            } finally {
              releaseRoom(entry);
            }
          },
          onRateLimited: () => countLimitHit(metrics, "asset-uploads"),
        });
  const slidesExport =
    options.slidesExport === undefined
      ? null
      : createSlidesExportRoute({
          ...options.slidesExport,
          authorize,
          isDocumentId: (id) => documentIdPattern.test(id),
          openRoom: (documentId) => {
            if (isShuttingDown) return null;
            const entry = enterRoom(documentId);
            return { room: entry.room, release: () => releaseRoom(entry) };
          },
          onRateLimited: () => countLimitHit(metrics, "slide-exports"),
        });
  const trustedProxies = options.trustedProxies ?? 0;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: maxMessageBytes,
    perMessageDeflate: false,
    handleProtocols: (offered) => (offered.has(subprotocol) ? subprotocol : false),
  });
  const http = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/admin/reauthorize") {
      void serveReauthorize(request, response).catch((error: unknown) => {
        logEvent("error", "admin.reauthorize_failed", { error });
        if (!response.headersSent) response.writeHead(500).end();
      });
    } else if (restorePath.test(path)) {
      void serveRestore(request, response, path).catch((error: unknown) => {
        logEvent("error", "admin.restore_failed", { error });
        if (!response.headersSent) response.writeHead(500).end();
      });
    } else if (mcp !== null && mcpPath.test(path)) {
      void mcp.handle(request, response, mcpPath.exec(path)![1]!).catch((error: unknown) => {
        logEvent("error", "mcp.failed", { error });
        if (!response.headersSent) response.writeHead(500).end();
      });
    } else if (assets !== null && assetPath.test(path)) {
      const [, documentId, name] = assetPath.exec(path)!;
      void assets.handle(request, response, documentId!, name).catch((error: unknown) => {
        logEvent("error", "assets.failed", { error });
        if (!response.headersSent) response.writeHead(500).end();
      });
    } else if (slidesExport !== null && slidesExportPath.test(path)) {
      void slidesExport.handle(request, response, slidesExportPath.exec(path)![1]!, whenGone(response)).catch((error: unknown) => {
        logEvent("error", "slides_export.failed", { error });
        if (!response.headersSent) response.writeHead(500).end();
      });
    } else if (path === "/unfurl" && unfurl !== null) {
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
    } else if (path === "/metrics" && metricsToken && !isToken(bearerToken(request.headers.authorization), metricsToken)) {
      response.writeHead(401, { "www-authenticate": "Bearer" }).end();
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
    for (const actor of actors.keys()) forgetActor(actor);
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
    const offered = (request.headers["sec-websocket-protocol"] ?? "").split(",").map((protocol) => protocol.trim());
    const protocolToken = offered.find((protocol) => protocol.startsWith(tokenProtocolPrefix))?.slice(tokenProtocolPrefix.length);
    // The token protocol can't be the one selected (that would echo the token), so molat must be offered with it.
    if (protocolToken !== undefined && !offered.includes(subprotocol)) return refuseUpgrade(socket, 400);
    const queryToken = acceptQueryToken ? url.searchParams.get("token") : null;
    const headerToken = bearerToken(request.headers.authorization) ?? protocolToken;
    const token = headerToken ?? queryToken;
    const isQueryToken = (headerToken ?? null) === null && queryToken !== null;
    if (!token) return refuseUpgrade(socket, 401);
    const authorization = await authorize(token, documentId);
    if (!authorization || isExpired(authorization)) return refuseUpgrade(socket, 401);
    if (isShuttingDown) return refuseUpgrade(socket, 503);
    if (socket.destroyed) return;
    if (isQueryToken) metrics.queryTokenConnections += 1;
    const wantsSavedCount = offered.includes(savedSubprotocol);
    wss.handleUpgrade(request, socket, head, (ws) => void serveConnection(ws, documentId, token, authorization, wantsSavedCount));
  }

  function refuseUpgrade(socket: Duplex, status: number): void {
    metrics.connectionsRefused += 1;
    if (socket.destroyed) return;
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  async function serveConnection(ws: WebSocket, documentId: string, token: string, authorization: Authorization, wantsSavedCount: boolean): Promise<void> {
    // Counted here, in the same tick the socket opens, so two upgrades can't both slip under the cap.
    const { actor } = authorization;
    let actorState = actors.get(actor);
    if (!actorState) {
      actorState = { connections: 0, syncRequests: new TokenBucket(syncRequestRate), replyBytes: new TokenBucket(byteRate) };
      actors.set(actor, actorState);
    }
    if (actorState.connections >= maxConnectionsPerActor) {
      countLimitHit(metrics, "connections-per-actor");
      metrics.connectionsRefused += 1;
      return ws.close(closeCode.rateLimited, "too many connections");
    }
    actorState.connections += 1;
    const { syncRequests, replyBytes } = actorState;
    const messages = new TokenBucket(messageRate);
    const bytes = new TokenBucket(byteRate);
    connections.add(ws);
    answeredPing.set(ws, true);
    ws.on("pong", () => answeredPing.set(ws, true));
    ws.on("error", (error) => logEvent("warn", "connection.error", { documentId, error }));
    /** The latest authorization; re-authorization replaces it, and the room reads it on every message. */
    let current = authorization;
    /** When the authorization was last confirmed by `authorize`. */
    let confirmedAt = performance.now();
    let room: Room | undefined;
    let isOpen = true;
    /** Set once the server closes the connection: nothing it sends after that is read. */
    let isClosing = false;
    let terminateTimer: NodeJS.Timeout | undefined;
    // Leaves the room at once, and destroys the socket if the client doesn't answer the close frame in time:
    // `ws` keeps delivering messages while it waits for the client's close frame.
    function closeConnection(code: number, reason: string): void {
      if (isClosing) return;
      isClosing = true;
      room?.leave(peer);
      ws.close(code, reason);
      terminateTimer = setTimeout(() => ws.terminate(), closeGraceMs);
      terminateTimer.unref();
    }
    const peer: Peer = {
      get authorization() {
        return current;
      },
      send(message) {
        if (ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > maxBufferedBytes) return void ws.terminate();
        ws.send(message);
      },
      close: closeConnection,
      wantsSavedCount,
      takeSyncComputation: () => syncRequests.take(1),
      // Capped at the burst, so a full bucket always lets one reply through, however large the document.
      takeReplyBytes: (size) => replyBytes.take(Math.min(size, byteRate.burst)),
    };
    const expire = () => closeConnection(closeCode.authorizationExpired, "authorization expired");
    let stopExpiryTimer = onExpiry(current, expire);
    type Outcome = "kept" | "revoked" | "failed";
    let checking: Promise<Outcome> | undefined;
    let freshCheck: Promise<Outcome> | undefined;
    const startCheck = (): Promise<Outcome> => (checking = checkAuthorization().finally(() => (checking = undefined)));
    // A periodic check joins one in flight; an on-demand check must read the backend after it was called.
    const reauthorizeWhenDue = (): Promise<Outcome> => checking ?? startCheck();
    const reauthorize = (): Promise<Outcome> => {
      if (!checking) return startCheck();
      return (freshCheck ??= checking.then(() => {
        freshCheck = undefined;
        return startCheck();
      }));
    };
    async function checkAuthorization(): Promise<Outcome> {
      let next: Authorization | null;
      let deadline: NodeJS.Timeout | undefined;
      try {
        next = await Promise.race([
          authorize(token, documentId),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error(`authorize took longer than ${reauthorizeTimeoutMs} ms`)), reauthorizeTimeoutMs);
          }),
        ]);
      } catch (error) {
        // Keep the connection through a short auth backend outage, so it doesn't drop every editor; expiry still
        // applies, and past the maximum staleness the connection is closed.
        metrics.reauthorizeFailures += 1;
        logEvent("warn", "connection.reauthorize_failed", { documentId, error });
        if (!isOpen || isClosing) return "failed";
        if (reauthorizeMaxStaleMs > 0 && performance.now() - confirmedAt > reauthorizeMaxStaleMs) {
          metrics.authorizationsRevoked += 1;
          closeConnection(closeCode.authorizationExpired, "authorization unconfirmed");
          return "revoked";
        }
        return "failed";
      } finally {
        clearTimeout(deadline);
      }
      if (!isOpen || isClosing) return "kept";
      if (!next || isExpired(next) || next.actor !== authorization.actor) {
        metrics.authorizationsRevoked += 1;
        closeConnection(closeCode.authorizationExpired, "authorization revoked");
        return "revoked";
      }
      current = next;
      confirmedAt = performance.now();
      stopExpiryTimer();
      stopExpiryTimer = onExpiry(current, expire);
      return "kept";
    }
    sessions.set(ws, { documentId, actor: authorization.actor, reauthorize });
    // Each connection's first check lands at a random point in the interval, so checks don't all arrive at once.
    let reauthorizeTimer: NodeJS.Timeout | undefined;
    const scheduleReauthorize = (delay: number) => {
      reauthorizeTimer = setTimeout(() => {
        void reauthorizeWhenDue().finally(() => isOpen && scheduleReauthorize(reauthorizeIntervalMs));
      }, delay);
      reauthorizeTimer.unref();
    };
    if (reauthorizeIntervalMs > 0) scheduleReauthorize(Math.random() * reauthorizeIntervalMs);
    const entry = enterRoom(documentId);
    const waiting: Uint8Array[] = [];

    ws.on("message", (data, isBinary) => {
      if (isClosing || ws.readyState !== ws.OPEN) return;
      if (!messages.take(1)) return limit("messages", "too many messages");
      if (!bytes.take((data as Buffer).byteLength)) return limit("bytes", "too many bytes");
      if (!isBinary) {
        countRejection(metrics, "text-message");
        return closeConnection(closeCode.malformedMessage, "binary messages only");
      }
      if (isExpired(current)) {
        countRejection(metrics, "authorization-expired");
        return closeConnection(closeCode.authorizationExpired, "authorization expired");
      }
      const message = data as Buffer;
      if (room) return room.receive(peer, message);
      if (waiting.length >= maxMessagesWhileLoading) {
        countRejection(metrics, "too-many-messages");
        return closeConnection(1008, "too many messages before sync");
      }
      waiting.push(message);
    });
    function limit(name: string, reason: string): void {
      countLimitHit(metrics, name);
      closeConnection(closeCode.rateLimited, reason);
    }
    ws.on("close", () => {
      actorState.connections -= 1;
      forgetActor(actor);
      isOpen = false;
      clearTimeout(terminateTimer);
      stopExpiryTimer();
      clearTimeout(reauthorizeTimer);
      sessions.delete(ws);
      connections.delete(ws);
      room?.leave(peer);
      releaseRoom(entry);
    });

    try {
      room = await entry.room;
    } catch (error) {
      logEvent("error", "document.load_failed", { documentId, error });
      ws.close(closeCode.internalError, "document unavailable");
      return;
    }
    if (!isOpen || isClosing) return;
    if (isShuttingDown) return void ws.close(serverRestartCode, "server restarting");
    if (room.isFailed) return void ws.close(closeCode.internalError, "document reloading");
    room.join(peer);
    for (const message of waiting.splice(0)) room.receive(peer, message);
  }

  function enterRoom(documentId: string): RoomEntry {
    const existing = rooms.get(documentId);
    if (existing) {
      existing.holders += 1;
      clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
      idleRooms.delete(existing);
      return existing;
    }
    const previousClose = closingRooms.get(documentId)?.done ?? Promise.resolve();
    const entry: RoomEntry = {
      documentId,
      holders: 1,
      room: previousClose.then(() => Room.load(documentId, store, roomOptions, metrics)),
    };
    entry.room.then(
      (room) => {
        entry.loaded = room;
        // The next connection waits for this close, which writes what is still pending, then loads what is stored.
        room.onFailed = () => {
          if (rooms.get(documentId) !== entry) return;
          clearTimeout(entry.idleTimer);
          idleRooms.delete(entry);
          rooms.delete(documentId);
          void closeRoom(entry);
        };
      },
      () => {
        if (rooms.get(documentId) === entry) rooms.delete(documentId);
      },
    );
    rooms.set(documentId, entry);
    return entry;
  }

  function releaseRoom(entry: RoomEntry): void {
    entry.holders -= 1;
    if (entry.holders > 0 || rooms.get(entry.documentId) !== entry) return;
    if (roomIdleMs === 0 || maxIdleRooms === 0) return closeIdleRoom(entry);
    entry.idleTimer = setTimeout(() => closeIdleRoom(entry), roomIdleMs);
    entry.idleTimer.unref();
    idleRooms.add(entry);
    // Bounded by construction: past the cap, the room idle longest closes now.
    if (idleRooms.size > maxIdleRooms) closeIdleRoom(idleRooms.values().next().value!);
  }

  function closeIdleRoom(entry: RoomEntry): void {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    idleRooms.delete(entry);
    if (entry.holders > 0 || rooms.get(entry.documentId) !== entry) return;
    rooms.delete(entry.documentId);
    void closeRoom(entry);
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

  async function reauthorizeConnections(filter: ConnectionFilter = {}): Promise<{ checked: number; revoked: number }> {
    const matching = [...sessions.values()].filter(
      (session) =>
        (filter.actor === undefined || session.actor === filter.actor) &&
        (filter.documentId === undefined || session.documentId === filter.documentId),
    );
    const outcomes: string[] = [];
    let next = 0;
    const worker = async () => {
      while (next < matching.length) outcomes.push(await matching[next++]!.reauthorize());
    };
    await Promise.all(Array.from({ length: Math.min(maxConcurrentChecks, matching.length) }, worker));
    return { checked: matching.length, revoked: outcomes.filter((outcome) => outcome === "revoked").length };
  }

  async function serveReauthorize(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!adminToken) return void response.writeHead(404).end();
    if (request.method !== "POST") return void response.writeHead(405, { allow: "POST" }).end();
    if (!isToken(bearerToken(request.headers.authorization), adminToken)) {
      return void response.writeHead(401, { "www-authenticate": "Bearer" }).end();
    }
    const body = await readBody(request, maxAdminBodyBytes);
    if (body === null) return void response.writeHead(413, { connection: "close" }).end();
    const filter = connectionFilter(body);
    if (!filter) {
      const expected = 'expected {"actor"?: string, "documentId"?: string}, with at least one, or {"all": true}\n';
      return void response.writeHead(400, { "content-type": "text/plain" }).end(expected);
    }
    const result = await reauthorizeConnections(filter);
    logEvent("info", "admin.reauthorize", { ...filter, ...result });
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  }

  /** `GET …/restore-points` lists a document's restore points; `POST …/restore` brings the document back to one. */
  async function serveRestore(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    if (!adminToken) return void response.writeHead(404).end();
    const [, documentId, action] = restorePath.exec(path)!;
    const method = action === "restore" ? "POST" : "GET";
    if (request.method !== method) return void response.writeHead(405, { allow: method }).end();
    if (!isToken(bearerToken(request.headers.authorization), adminToken)) {
      return void response.writeHead(401, { "www-authenticate": "Bearer" }).end();
    }
    if (!documentIdPattern.test(documentId!)) return void response.writeHead(404).end();
    if (!store.listRestorePoints || !store.loadRestorePoint || !store.recordRestore) return void response.writeHead(404).end();
    const json = (status: number, value: unknown): void =>
      void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (action === "restore-points") {
      const points = await store.listRestorePoints(documentId!);
      return json(200, { restorePoints: points.map(({ version, createdAt }) => ({ version, createdAt: createdAt.toISOString() })) });
    }
    const body = await readBody(request, maxAdminBodyBytes);
    if (body === null) return void response.writeHead(413, { connection: "close" }).end();
    const wanted = restoreRequest(body);
    if (!wanted) return json(400, { error: 'expected {"version": number, "requestedBy"?: string}' });
    if (isShuttingDown) return void response.writeHead(503).end();
    const state = await store.loadRestorePoint(documentId!, wanted.version);
    if (!state) return json(404, { error: "no such restore point" });
    // Recorded before it is applied, so no restore goes unaudited; a failed restore leaves a row for one not done.
    await store.recordRestore(documentId!, wanted);
    // Shutdown may have started during the awaits above, and no longer tracks new rooms.
    if (isShuttingDown) return void response.writeHead(503).end();
    // Held like a connection, so the room stays loaded until the restore is stored, and closes after if no one is in it.
    const entry = enterRoom(documentId!);
    try {
      await (await entry.room).restore(state);
    } finally {
      releaseRoom(entry);
    }
    logEvent("info", "admin.restore", { documentId, ...wanted });
    json(200, { version: wanted.version });
  }

  return {
    http,
    metrics,
    reauthorize: reauthorizeConnections,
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
      chartUrls?.close();
      const downloadsAnswered = slidesExport?.close();
      clearInterval(heartbeat);
      for (const ws of connections) ws.close(serverRestartCode, "server restarting");
      // Rooms already closing keep retrying their flush; shutdown gives them all the same deadline.
      const deadline = Date.now() + shutdownSaveMs;
      for (const entry of rooms.values()) clearTimeout(entry.idleTimer);
      idleRooms.clear();
      const closing = [...rooms.values(), ...[...closingRooms.values()].map(({ entry }) => entry)];
      rooms.clear();
      await Promise.all([...closing.map((entry) => closeRoom(entry, deadline)), connectionsClosed(shutdownGraceMs), downloadsAnswered]);
      for (const ws of connections) ws.terminate();
      wss.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

/**
 * The filter in an admin request body: `{"actor"?: string, "documentId"?: string}` with at least one field, or
 * `{"all": true}` for every connection, so a stray `{}` can't re-check every connection at once. Null otherwise.
 */
function connectionFilter(body: string): ConnectionFilter | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed);
  if (entries.length === 1 && entries[0]![0] === "all") return entries[0]![1] === true ? {} : null;
  const filter: ConnectionFilter = {};
  for (const [key, value] of entries) {
    if (typeof value !== "string") return null;
    if (key === "actor") filter.actor = value;
    else if (key === "documentId") filter.documentId = value;
    else return null;
  }
  return entries.length > 0 ? filter : null;
}

/** `/mcp/<documentId>`. */
const mcpPath = /^\/mcp\/([^/]+)$/;

/** `/admin/documents/<id>/restore-points` or `/admin/documents/<id>/restore`. */
const restorePath = /^\/admin\/documents\/([^/]+)\/(restore-points|restore)$/;

/**
 * The body of a restore request: `{"version": number, "requestedBy"?: string}`. Null otherwise. `requestedBy` is the name
 * the caller claims: it is not verified (anyone with the admin token can send any name) until real auth (#65).
 */
function restoreRequest(body: string): { version: number; requestedBy: string | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { version, requestedBy, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !Number.isSafeInteger(version) || (version as number) < 1) return null;
  if (requestedBy !== undefined && (typeof requestedBy !== "string" || requestedBy.length > 256)) return null;
  return { version: version as number, requestedBy: requestedBy ?? null };
}

/** Compares in constant time, so response timing doesn't reveal how much of the token matched. */
function isToken(given: string | null, expected: Buffer): boolean {
  if (given === null) return false;
  const bytes = Buffer.from(given);
  return bytes.byteLength === expected.byteLength && timingSafeEqual(bytes, expected);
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
