// The @molat/backend PresenceChannel over the REST+SSE server: POST to publish, an event stream for the others.
import { BackendError, maxPresenceStateBytes, presenceTiming, type PresenceChannel, type PresencePeer, type PresenceState } from "@molat/backend";
import type { Actor } from "@molat/engine";
import { followEventStream } from "./event-stream.ts";
import { request, type Connection } from "./http.ts";
import { parseJson } from "./json.ts";

/** A repeating timer. Injected so tests can move time forward; the kit's `Clock` fits. */
export interface RepeatingTimer {
  every(ms: number, task: () => void): () => void;
}

const systemTimer: RepeatingTimer = {
  every(ms, task) {
    const timer = setInterval(task, ms);
    (timer as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  },
};

const encoder = new TextEncoder();

interface Waiter {
  readonly version: number;
  resolve(): void;
  reject(error: unknown): void;
}

/** Presence in one document on a server made with `createSyncServer`. */
export function createSsePresenceChannel(connection: Connection, documentId: string, options: { timer?: RepeatingTimer } = {}): PresenceChannel {
  const path = `/documents/${encodeURIComponent(documentId)}`;
  const closing = new AbortController();
  const listeners = new Set<(peers: readonly PresencePeer[]) => void>();
  const peers = new Map<string, PresencePeer>();
  // This stream's peer id, once the server has said hello; a reconnect brings a new one.
  let ownPeerId: string | undefined;
  let streamError: BackendError | undefined;
  let onConnected: (() => void)[] = [];

  // Publishing sends only the latest state, one request at a time, so states can't arrive out of order.
  let desired: PresenceState | null = null;
  let version = 0;
  let isSending = false;
  let waiters: Waiter[] = [];

  function report(): void {
    const list = [...peers.values()];
    for (const listener of [...listeners]) listener(list);
  }

  function connected(): Promise<string> {
    if (ownPeerId !== undefined) return Promise.resolve(ownPeerId);
    if (streamError && streamError.kind !== "offline") return Promise.reject(streamError);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new BackendError("offline", "the presence stream isn't connected")), connection.timeoutMs ?? 10_000);
      onConnected.push(() => {
        clearTimeout(timeout);
        if (ownPeerId !== undefined) resolve(ownPeerId);
        else reject(streamError ?? new BackendError("offline", "the channel is closed"));
      });
    });
  }

  function settleConnected(): void {
    const pending = onConnected;
    onConnected = [];
    for (const settle of pending) settle();
  }

  async function sendLatest(): Promise<void> {
    if (isSending) return;
    isSending = true;
    try {
      while (waiters.length > 0) {
        const sending = version;
        const state = desired;
        try {
          const peerId = await connected();
          const response = await request(connection, "POST", `${path}/presence`, {
            body: JSON.stringify({ peerId, state }),
            contentType: "application/json",
            signal: closing.signal,
            // 410: the server no longer has the stream this peer id came from. The stream reconnects and its hello
            // publishes again under the new id, so this is `offline`, not `not-found`.
            refusal: (refused) => (refused.status === 410 ? new BackendError("offline", "the presence stream this peer id came from is gone") : undefined),
          });
          await response.body?.cancel();
          settle(sending, (waiter) => waiter.resolve());
        } catch (error) {
          settle(sending, (waiter) => waiter.reject(error));
        }
      }
    } finally {
      isSending = false;
    }
  }

  function settle(upTo: number, outcome: (waiter: Waiter) => void): void {
    const done = waiters.filter((waiter) => waiter.version <= upTo);
    waiters = waiters.filter((waiter) => waiter.version > upTo);
    for (const waiter of done) outcome(waiter);
  }

  function publishLatest(): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => waiters.push({ version, resolve, reject }));
    void sendLatest();
    return promise;
  }

  const stopStream = followEventStream(
    connection,
    `${path}/events?for=presence`,
    {
      onHello(hello) {
        ownPeerId = hello.peerId;
        streamError = undefined;
        // A new stream starts with no peers; the server sends the present ones next.
        peers.clear();
        report();
        settleConnected();
        // The server forgot this peer with the old stream: publish again, as a new version, so a send still in flight
        // under the old peer id can't count for it.
        if (desired !== null) {
          version += 1;
          void publishLatest().catch(() => {});
        }
      },
      onEvent(name, data) {
        const value = parseJson(data);
        if (name === "peer") {
          const peer = peerFrom(value);
          if (!peer || peer.peerId === ownPeerId) return;
          peers.set(peer.peerId, peer);
          report();
        } else if (name === "leave") {
          const peerId = (value as { peerId?: unknown } | undefined)?.peerId;
          if (typeof peerId === "string" && peers.delete(peerId)) report();
        }
      },
      onDown(error) {
        ownPeerId = undefined;
        streamError = error;
        if (peers.size > 0) {
          peers.clear();
          report();
        }
        if (error.kind !== "offline") settleConnected();
      },
    },
    16 * 1024,
  );

  // While present, publish again before the server would think this peer stale.
  const stopRepublishing = (options.timer ?? systemTimer).every(presenceTiming.republishMs, () => {
    if (desired !== null && ownPeerId !== undefined && waiters.length === 0) void publishLatest().catch(() => {});
  });

  return {
    async publish(state) {
      if (closing.signal.aborted) throw new BackendError("offline", "the channel is closed");
      if (state !== null && encoder.encode(JSON.stringify(state)).length > maxPresenceStateBytes) {
        throw new BackendError("too-large", `a presence state is at most ${maxPresenceStateBytes} bytes`);
      }
      desired = state;
      version += 1;
      return publishLatest();
    },

    subscribe(listener) {
      listeners.add(listener);
      if (peers.size > 0) listener([...peers.values()]);
      return () => void listeners.delete(listener);
    },

    close() {
      if (closing.signal.aborted) return;
      // Ending the stream is the leave: the server removes this peer for everyone when it closes.
      closing.abort();
      stopStream();
      stopRepublishing();
      ownPeerId = undefined;
      settleConnected();
      listeners.clear();
    },
  };
}

/** A peer from the stream, checked field by field: the state is the other client's, and untrusted. */
function peerFrom(value: unknown): PresencePeer | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { peerId, actor, displayName, state, updatedAt } = value as Record<string, unknown>;
  if (typeof peerId !== "string" || typeof updatedAt !== "number") return undefined;
  if (typeof state !== "object" || state === null || Array.isArray(state)) return undefined;
  const { kind, id } = (actor ?? {}) as { kind?: unknown; id?: unknown };
  if ((kind !== "user" && kind !== "agent" && kind !== "system") || typeof id !== "string") return undefined;
  return {
    peerId,
    actor: { kind, id } satisfies Actor,
    // The server set the actor and name from its own check of the token.
    isVerified: true,
    ...(typeof displayName === "string" ? { displayName } : {}),
    state: state as PresenceState,
    updatedAt,
  };
}
