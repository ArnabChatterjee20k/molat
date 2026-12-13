// createMolatBackend: the editor's Backend for a molat-server.
import { defaultTimeoutMs, type Backend, type Identity } from "@molat/backend";
import { createMolatAssetStore } from "./asset-store.ts";
import { Connection, type WebSocketConstructor } from "./connection.ts";
import { MolatPresenceChannel, systemClock, type Clock } from "./presence-channel.ts";
import { MolatUpdateChannel } from "./update-channel.ts";
import { syncUpdateFraming } from "./wire.ts";

/** molat-server's default `MOLAT_MAX_MESSAGE_BYTES`. */
export const defaultMaxMessageBytes = 1024 * 1024;

export interface MolatBackendOptions {
  /** Where molat-server listens, such as `https://collab.example.com` (or `wss://`). Rooms are at `<url>/collab/<documentId>`. */
  readonly url: string;
  /** Who this is. `token()` is required: it is offered to the server as the `molat.token.<token>` subprotocol. */
  readonly identity: Identity;
  /** The server's `MOLAT_MAX_MESSAGE_BYTES`. Default 1 MiB, the server's default. */
  readonly maxMessageBytes?: number;
  /** How long a call waits for the connection or the server's answer. Default `defaultTimeoutMs`. */
  readonly timeoutMs?: number;
  /** Shows the document read-only from the start. Default: the token's `access` claim, when it is a JWT with one. */
  readonly isReadOnly?: boolean;
  /** Default the global `WebSocket` (browsers, Node 22+, Bun, Deno). */
  readonly WebSocket?: WebSocketConstructor;
  /** Default the system clock. Tests pass a manual one. */
  readonly clock?: Clock;
  /** Used by `assets` (image uploads) to reach the server over HTTP. Default the global `fetch`. */
  readonly fetch?: typeof globalThis.fetch;
  /** How long one image upload may take. Default 60 s. */
  readonly assetTimeoutMs?: number;
}

/**
 * A Backend whose `updates` and `presence` talk to molat-server over one WebSocket per open document.
 * - Cursors are state vectors; `loadSince` and the acknowledgement of `send` are sync step 1 / step 2 exchanges.
 * - `maxUpdateBytes` is the server's message cap minus the sync framing. A bigger update is refused with `too-large`
 *   before it is sent, and a close with 1009 is reported as `too-large`, never `offline`.
 * - Each `send` is one message: the adapter never merges updates, and never answers the server's step 1 with a
 *   merged diff (it holds no document).
 * - Presence peers carry the actor the server stamped from its check of the token, so they are verified.
 */
export function createMolatBackend(options: MolatBackendOptions): Backend {
  const { identity } = options;
  if (!identity.token) throw new TypeError("createMolatBackend needs identity.token(): molat-server accepts no connection without a token");
  const token: () => Promise<string> = identity.token.bind(identity);
  const url = options.url.replace(/\/+$/, "").replace(/^http(s?):/, "ws$1:");
  const WebSocket = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
  if (!WebSocket) throw new TypeError("no WebSocket here: pass options.WebSocket");
  const maxUpdateBytes = (options.maxMessageBytes ?? defaultMaxMessageBytes) - syncUpdateFraming;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const clock = options.clock ?? systemClock;
  const connections = documentConnections(
    (documentId) =>
      new Connection({
        url,
        documentId,
        token,
        WebSocket: WebSocket!,
        timeoutMs,
        isReadOnly: options.isReadOnly,
        maxUpdateBytes,
      }),
  );

  return {
    identity,
    updates: (documentId) => new MolatUpdateChannel(connections.connectionFor(documentId), documentId, maxUpdateBytes),
    presence: (documentId) => new MolatPresenceChannel(connections.connectionFor(documentId), clock),
    assets: createMolatAssetStore({ url: options.url, identity, ...(options.assetTimeoutMs === undefined ? {} : { timeoutMs: options.assetTimeoutMs }), ...(options.fetch ? { fetch: options.fetch } : {}) }),
  };
}

/** The open connection of each document, shared by its channels. `size` is how many documents have one. */
export function documentConnections(open: (documentId: string) => Connection) {
  const connections = new Map<string, Connection>();
  return {
    get size(): number {
      return connections.size;
    },
    connectionFor(documentId: string): Connection {
      const existing = connections.get(documentId);
      if (existing && existing.status.state !== "closed" && existing.holders > 0) return existing;
      const connection = open(documentId);
      connections.set(documentId, connection);
      // Its last channel closed it: forget it, unless a newer connection for the document has taken its place.
      const stop = connection.onStatus((status) => {
        if (status.state !== "closed") return;
        stop();
        if (connections.get(documentId) === connection) connections.delete(documentId);
      });
      return connection;
    },
  };
}
