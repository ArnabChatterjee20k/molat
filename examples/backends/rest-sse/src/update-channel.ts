// The @molat/backend UpdateChannel over the REST+SSE server: POST to send, GET to load, an event stream for live updates.
import { BackendError, type ChannelStatus, type UpdateChannel, type UpdatesSince } from "@molat/backend";
import { fromBase64 } from "./base64.ts";
import { followEventStream } from "./event-stream.ts";
import { jsonOf, request, type Connection } from "./http.ts";

/** A page of `GET /updates` is at most 4 MiB of updates, and no row is bigger; as base64 in JSON, a little over 4/3. */
const maxPageResponseBytes = 6 * 1024 * 1024;

/** A channel to one document on a server made with `createSyncServer`. */
export function createSseUpdateChannel(connection: Connection, documentId: string): UpdateChannel {
  const path = `/documents/${encodeURIComponent(documentId)}`;
  const closing = new AbortController();
  const statusListeners = new Set<(status: ChannelStatus) => void>();
  const updateListeners = new Set<(updates: readonly Uint8Array[]) => void>();
  let status: ChannelStatus = { state: "connecting" };

  function setStatus(next: ChannelStatus): void {
    if (status.state === "closed") return;
    status = next;
    for (const listener of [...statusListeners]) listener(status);
  }

  function ensureOpen(): void {
    if (closing.signal.aborted) throw new BackendError("offline", "the channel is closed");
  }

  const stopStream = followEventStream(
    connection,
    `${path}/events?for=updates`,
    {
      onHello: (hello) => setStatus({ state: "online", isReadOnly: hello.isReadOnly, limits: { maxUpdateBytes: hello.maxUpdateBytes } }),
      onEvent(name, data) {
        if (name !== "update") return;
        const update = fromBase64(data);
        if (update === undefined) return;
        for (const listener of [...updateListeners]) listener([update]);
      },
      // Keep what the last hello said about access and limits while reconnecting.
      onDown: (error) => setStatus({ ...status, state: "offline", error }),
    },
    // The largest event is one update at the largest limit the server could state, as base64.
    64 * 1024 * 1024,
  );

  return {
    get status() {
      return status;
    },

    onStatus(listener) {
      statusListeners.add(listener);
      return () => void statusListeners.delete(listener);
    },

    subscribe(listener) {
      updateListeners.add(listener);
      return () => void updateListeners.delete(listener);
    },

    async send(update) {
      ensureOpen();
      const limit = status.limits?.maxUpdateBytes;
      if (limit !== undefined && update.byteLength > limit) throw new BackendError("too-large", `the update is over ${limit} bytes`);
      const response = await request(connection, "POST", `${path}/updates`, { body: update.slice(), contentType: "application/octet-stream", signal: closing.signal });
      await response.body?.cancel();
    },

    async loadSince(cursor) {
      ensureOpen();
      const updates: Uint8Array[] = [];
      let since = cursor;
      for (;;) {
        const query = since === null ? "" : `?since=${encodeURIComponent(since)}`;
        const response = await request(connection, "GET", `${path}/updates${query}`, { signal: closing.signal });
        const page = pageFrom(await jsonOf(response, maxPageResponseBytes));
        updates.push(...page.updates);
        since = page.cursor;
        if (!page.hasMore) return { updates, cursor: page.cursor } satisfies UpdatesSince;
      }
    },

    async compact(merged, upTo) {
      ensureOpen();
      const response = await request(connection, "POST", `${path}/compact?upTo=${encodeURIComponent(upTo)}`, {
        body: merged.slice(),
        contentType: "application/octet-stream",
        signal: closing.signal,
      });
      await response.body?.cancel();
    },

    close() {
      if (closing.signal.aborted) return;
      closing.abort();
      stopStream();
      setStatus({ state: "closed" });
      statusListeners.clear();
      updateListeners.clear();
    },
  };
}

function pageFrom(body: unknown): { updates: Uint8Array[]; cursor: string; hasMore: boolean } {
  const { updates, cursor, hasMore } = (body ?? {}) as { updates?: unknown; cursor?: unknown; hasMore?: unknown };
  if (!Array.isArray(updates) || typeof cursor !== "string" || typeof hasMore !== "boolean") throw new BackendError("invalid", "the backend sent a malformed page of updates");
  const decoded = updates.map((update) => (typeof update === "string" ? fromBase64(update) : undefined));
  if (decoded.some((update) => update === undefined)) throw new BackendError("invalid", "the backend sent an update that isn't base64");
  return { updates: decoded as Uint8Array[], cursor, hasMore };
}
