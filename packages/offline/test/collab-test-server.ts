import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { WebSocketServer, type WebSocket } from "ws";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";

/**
 * A small in-process stand-in for molat-server (PRs #6 and #20): the same URL, the token as a
 * `molat.token.<token>` subprotocol next to `molat` (which the server selects), message tags,
 * handshake (the server sends sync step 1 on join and answers every step 1 with a step 2), awareness relay
 * and close codes. Documents live in `docs`, which a test can carry across a restart.
 */
export interface TestServer {
  readonly url: string;
  readonly port: number;
  readonly docs: Map<string, Y.Doc>;
  /** Open sockets right now. */
  readonly openConnections: number;
  /** Every connection accepted so far. */
  readonly acceptedConnections: number;
  /** Tokens seen, in order. */
  readonly tokens: string[];
  /** The request URL of every upgrade, in order. */
  readonly requestUrls: string[];
  /** Every document update clients sent (sync step 2 and updates), in order. */
  readonly receivedUpdates: Uint8Array[];
  /** Connections closed because they sent too many messages before the server joined them (1008). */
  readonly tooManyMessagesCloses: number;
  /** Sync step 1 messages clients sent, handshake included. */
  readonly stepOnesReceived: number;
  /** The subprotocols each accepted connection offered, in order. */
  readonly offeredProtocols: string[][];
  /** When true, the server reads messages but never answers (a stalled connection). */
  isUnresponsive: boolean;
  /** When true, a server that sends saved counts (`savedCounts`) holds them back, e.g. to test an edit not yet stored. */
  holdSavedCounts: boolean;
  /** Sends a raw message to every open connection (e.g. a saved count, well-formed or not). */
  sendToClients(message: Uint8Array): void;
  /** Closes every open connection with `code` and `reason`, and keeps listening (e.g. 4401 "authorization revoked"). */
  closeConnections(code: number, reason: string): void;
  /** Closes every client with `code` (1012 = restarting) and stops listening. */
  close(code?: number): Promise<void>;
}

export interface TestServerOptions {
  port?: number;
  docs?: Map<string, Y.Doc>;
  /**
   * Access for a token; null refuses the upgrade with 401. Checked on upgrade and again on every write, so a
   * test can lower a role mid-session (the write is then closed with 4403). Default: every token may edit.
   */
  access?: (token: string | null) => "edit" | "read" | null;
  /** Close the first accepted connection with this code right after the handshake starts (e.g. 4401). */
  closeFirstConnectionWith?: number;
  /**
   * Join each connection this long after it opens, like molat-server while it loads a room: messages are
   * buffered, and more than 100 of them close the connection with 1008.
   */
  joinDelayMs?: number;
  /**
   * Called for each connection once it has synced (the server answered the client's confirmation request
   * after joining it); `close` closes that connection, e.g. with 4429.
   */
  afterSync?: (close: (code: number, reason: string) => void) => void;
  /** Called for each update a client sends; returning a close closes it unapplied (e.g. 4413). */
  onWrite?: (update: Uint8Array) => { code: number; reason: string } | null;
  /**
   * Like molat-server for a client that offers `molat.saved`: after each sync step 2 or update it applied, sends a
   * message of type 100 with the number of those it received on the connection. It never selects `molat.saved`.
   */
  savedCounts?: boolean;
  /** Picks the subprotocol from those offered, in place of `molat` (e.g. a server that echoes the token). */
  selectProtocol?: (offered: Set<string>) => string | false;
}

const maxMessagesWhileLoading = 100;
const subprotocol = "molat";
const tokenProtocolPrefix = "molat.token.";

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const docs = options.docs ?? new Map<string, Y.Doc>();
  const access = options.access ?? (() => "edit");
  const awarenessByDoc = new Map<string, awarenessProtocol.Awareness>();
  const peers = new Map<string, Set<WebSocket>>();
  const tokens: string[] = [];
  const requestUrls: string[] = [];
  const receivedUpdates: Uint8Array[] = [];
  const offeredProtocols: string[][] = [];
  let stepOnesReceived = 0;
  let acceptedConnections = 0;
  let tooManyMessagesCloses = 0;
  const sockets = new Set<WebSocket>();
  let isClosing = false;

  const http: Server = createServer((_, response) => response.writeHead(404).end());
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: options.selectProtocol ?? ((offered) => (offered.has(subprotocol) ? subprotocol : false)),
  });

  const server: TestServer = {
    url: "",
    port: 0,
    docs,
    get openConnections() {
      return sockets.size;
    },
    get acceptedConnections() {
      return acceptedConnections;
    },
    get tooManyMessagesCloses() {
      return tooManyMessagesCloses;
    },
    get stepOnesReceived() {
      return stepOnesReceived;
    },
    offeredProtocols,
    holdSavedCounts: false,
    sendToClients(message: Uint8Array) {
      for (const socket of sockets) socket.send(message);
    },
    tokens,
    requestUrls,
    receivedUpdates,
    isUnresponsive: false,
    closeConnections(code: number, reason: string) {
      for (const socket of sockets) socket.close(code, reason);
    },
    async close(code = 1012) {
      isClosing = true;
      for (const ws of sockets) ws.close(code, "server restarting");
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (const ws of sockets) ws.terminate();
      for (const awareness of awarenessByDoc.values()) awareness.destroy();
      wss.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };

  function docFor(documentId: string): { doc: Y.Doc; awareness: awarenessProtocol.Awareness; room: Set<WebSocket> } {
    let doc = docs.get(documentId);
    if (!doc) {
      doc = new Y.Doc();
      docs.set(documentId, doc);
    }
    let awareness = awarenessByDoc.get(documentId);
    if (!awareness || awareness.doc !== doc) {
      awareness = new awarenessProtocol.Awareness(doc);
      awareness.setLocalState(null);
      awarenessByDoc.set(documentId, awareness);
      const room = peersOf(documentId);
      const currentDoc = doc;
      currentDoc.on("update", (update: Uint8Array, origin: unknown) => {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, 0);
        syncProtocol.writeUpdate(encoder, update);
        const message = encoding.toUint8Array(encoder);
        for (const peer of room) if (peer !== origin && docs.get(documentId) === currentDoc) peer.send(message);
      });
      awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, 1);
        encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness!, added.concat(updated, removed)));
        const message = encoding.toUint8Array(encoder);
        for (const peer of room) peer.send(message);
      });
    }
    return { doc, awareness, room: peersOf(documentId) };
  }

  function peersOf(documentId: string): Set<WebSocket> {
    let room = peers.get(documentId);
    if (!room) peers.set(documentId, (room = new Set()));
    return room;
  }

  http.on("upgrade", (request, socket, head) => {
    if (isClosing) {
      // Like molat-server while shutting down.
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    requestUrls.push(request.url ?? "");
    const url = new URL(request.url ?? "/", "http://localhost");
    const documentId = /^\/collab\/([^/]+)$/.exec(url.pathname)?.[1];
    const offered = (request.headers["sec-websocket-protocol"] ?? "").split(",").map((protocol) => protocol.trim());
    const protocolToken = offered.find((protocol) => protocol.startsWith(tokenProtocolPrefix))?.slice(tokenProtocolPrefix.length);
    if (protocolToken !== undefined && !offered.includes(subprotocol)) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const token = protocolToken ?? url.searchParams.get("token");
    if (token !== null) tokens.push(token);
    if (!documentId || access(token) === null) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      acceptedConnections += 1;
      offeredProtocols.push(offered);
      sockets.add(ws);
      const { doc, awareness, room } = docFor(documentId);
      room.add(ws);
      const owned = new Set<number>();
      ws.on("close", () => {
        sockets.delete(ws);
        room.delete(ws);
        if (owned.size > 0) awarenessProtocol.removeAwarenessStates(awareness, [...owned], null);
      });
      let hasJoined = false;
      let repliesAfterJoin = 0;
      let updatesReceived = 0;
      const waiting: Buffer[] = [];
      ws.on("message", (data: Buffer) => {
        if (hasJoined) return receive(data);
        if (waiting.length >= maxMessagesWhileLoading) {
          tooManyMessagesCloses += 1;
          ws.close(1008, "too many messages before sync");
          return;
        }
        waiting.push(data);
      });
      const receive = (data: Buffer) => {
        if (server.isUnresponsive) return;
        const decoder = decoding.createDecoder(new Uint8Array(data));
        const type = decoding.readVarUint(decoder);
        if (type === 0) {
          const syncType = decoding.readVarUint(decoder);
          if (syncType === syncProtocol.messageYjsSyncStep1) {
            stepOnesReceived += 1;
            const reply = encoding.createEncoder();
            encoding.writeVarUint(reply, 0);
            syncProtocol.writeSyncStep2(reply, doc, decoding.readVarUint8Array(decoder));
            ws.send(encoding.toUint8Array(reply));
            repliesAfterJoin += 1;
            // The first step 1 is the client's handshake; the next one asks to confirm what it sent after joining.
            if (repliesAfterJoin === 2) options.afterSync?.((code, reason) => ws.close(code, reason));
            return;
          }
          const update = decoding.readVarUint8Array(decoder);
          receivedUpdates.push(update);
          const refusal = options.onWrite?.(update);
          if (refusal) {
            ws.close(refusal.code, refusal.reason);
            return;
          }
          if (access(token) === "read") {
            const { structs, ds } = Y.decodeUpdate(update);
            if (structs.length > 0 || ds.clients.size > 0) ws.close(4403, "read-only");
            return;
          }
          Y.applyUpdate(doc, update, ws);
          updatesReceived += 1;
          if (options.savedCounts && offered.includes("molat.saved") && !server.holdSavedCounts) {
            const saved = encoding.createEncoder();
            encoding.writeVarUint(saved, 100);
            encoding.writeVarUint(saved, updatesReceived);
            ws.send(encoding.toUint8Array(saved));
          }
        } else if (type === 1) {
          const update = decoding.readVarUint8Array(decoder);
          const before = new Set(awareness.getStates().keys());
          awarenessProtocol.applyAwarenessUpdate(awareness, update, ws);
          for (const id of awareness.getStates().keys()) if (!before.has(id)) owned.add(id);
        }
      };
      const join = () => {
        if (ws.readyState !== ws.OPEN) return;
        hasJoined = true;
        const step1 = encoding.createEncoder();
        encoding.writeVarUint(step1, 0);
        syncProtocol.writeSyncStep1(step1, doc);
        ws.send(encoding.toUint8Array(step1));
        for (const data of waiting.splice(0)) receive(data);
        if (options.closeFirstConnectionWith !== undefined && acceptedConnections === 1) {
          ws.close(options.closeFirstConnectionWith, "authorization expired");
        }
      };
      if (options.joinDelayMs) setTimeout(join, options.joinDelayMs);
      else join();
    });
  });

  const address = await new Promise<AddressInfo>((resolve) =>
    http.listen(options.port ?? 0, "127.0.0.1", () => resolve(http.address() as AddressInfo)),
  );
  Object.assign(server, { url: `ws://127.0.0.1:${address.port}`, port: address.port });
  return server;
}
