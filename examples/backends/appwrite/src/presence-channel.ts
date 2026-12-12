// The @molat/backend PresenceChannel on Appwrite Presences and Realtime. Each open channel is one presence log, which
// Appwrite stamps with the signed-in user's id: that id is the peer's actor, so peers are verified. The document and
// the state travel in the log's metadata. Realtime announces every change; a periodic list catches what it missed
// (before its socket was up, or during a reconnect), and moves a peer only forward in time.
import { BackendError, maxPresenceStateBytes, presenceTiming, type PresenceChannel, type PresencePeer, type PresenceState } from "@molat/backend";
import { Channel, Permission, Presences, Role, type Models } from "appwrite";
import { backendErrorFrom, createSession, randomId, settingsOf, type AppwriteProject } from "./session.ts";

/** A repeating timer. Injected so tests can move time forward; the kit's `Clock` fits. */
export interface RepeatingTimer {
  now(): number;
  every(ms: number, task: () => void): () => void;
}

const systemTimer: RepeatingTimer = {
  now: () => Date.now(),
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

export interface AppwritePresenceOptions {
  readonly timer?: RepeatingTimer;
  /** How often to list the present peers, for changes Realtime missed. Default 3 s. */
  readonly pollMs?: number;
}

export function createAppwritePresenceChannel(project: AppwriteProject, documentId: string, options: AppwritePresenceOptions = {}): PresenceChannel {
  const settings = settingsOf(project);
  const session = createSession(settings);
  const presences = new Presences(settings.client);
  const timer = options.timer ?? systemTimer;
  const peerId = randomId();
  const listeners = new Set<(peers: readonly PresencePeer[]) => void>();
  const peers = new Map<string, PresencePeer & { expiresAt: number }>();
  // When each peer that left was last updated, so a list that started before it left doesn't bring it back.
  const departed = new Map<string, number>();
  let isClosed = false;

  // Only the latest state is sent, one request at a time, so states can't arrive out of order.
  let desired: PresenceState | null = null;
  let version = 0;
  let isSending = false;
  let waiters: Waiter[] = [];

  function report(): void {
    const list = [...peers.values()].map(({ expiresAt: _expiresAt, ...peer }) => peer);
    for (const listener of [...listeners]) listener(list);
  }

  /** A change Realtime announced: always the newest. */
  function see(log: Models.Presence, isGone: boolean): void {
    if (log.$id === peerId) return;
    const peer = isGone ? undefined : peerFrom(log, documentId);
    if (!peer) {
      if (peers.delete(log.$id)) report();
      const updatedAt = Date.parse(log.$updatedAt);
      if (isGone && Number.isFinite(updatedAt)) departed.set(log.$id, updatedAt);
      return;
    }
    peers.set(log.$id, peer);
    report();
  }

  /** What a list found: older than what Realtime already brought, or than a departure, it changes nothing. */
  function seeListed(logs: readonly Models.Presence[]): void {
    let changed = false;
    for (const log of logs) {
      const peer = log.$id === peerId ? undefined : peerFrom(log, documentId);
      if (!peer || peer.updatedAt <= (departed.get(log.$id) ?? -Infinity) || peer.updatedAt <= (peers.get(log.$id)?.updatedAt ?? -Infinity)) continue;
      peers.set(log.$id, peer);
      changed = true;
    }
    if (changed) report();
  }

  async function sendLatest(): Promise<void> {
    if (isSending) return;
    isSending = true;
    try {
      while (waiters.length > 0) {
        const sending = version;
        const state = desired;
        try {
          await session.run(async (user) => {
            if (state === null) {
              await presences.delete({ presenceId: peerId }).catch((error: unknown) => {
                if (backendErrorFrom(error).kind !== "not-found") throw error;
              });
              return;
            }
            await presences.upsert({
              presenceId: peerId,
              status: "online",
              // Members may read it; only this user may change it (Appwrite's default for the creator).
              permissions: [Permission.read(Role.label(settings.memberLabel)), Permission.update(Role.user(user.id)), Permission.delete(Role.user(user.id))],
              expiresAt: new Date(timer.now() + presenceTiming.staleAfterMs).toISOString(),
              metadata: { documentId, state },
            });
          });
          settle(sending, (waiter) => waiter.resolve());
        } catch (error) {
          settle(sending, (waiter) => waiter.reject(backendErrorFrom(error)));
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

  const unsubscribe = settings.client.subscribe<Models.Presence>(Channel.presences(), (event) => {
    if (event.payload?.$id !== undefined) see(event.payload, event.events.some((name) => name.endsWith(".delete")));
  });
  const listPresent = () =>
    void session.run(() => presences.list()).then(
      (list) => {
        if (!isClosed) seeListed(list.presences);
      },
      () => {},
    );
  listPresent();

  // While present, publish again before the expiry; and drop the others whose expiry has passed without a word.
  const stopTimers = [
    timer.every(options.pollMs ?? 3000, listPresent),
    timer.every(presenceTiming.republishMs, () => {
      if (desired !== null && waiters.length === 0) void publishLatest().catch(() => {});
    }),
    timer.every(1000, () => {
      const now = timer.now();
      let changed = false;
      for (const [id, peer] of peers) if (peer.expiresAt <= now) changed = peers.delete(id) || changed;
      if (changed) report();
    }),
  ];

  return {
    async publish(state) {
      if (isClosed) throw new BackendError("offline", "the channel is closed");
      if (state !== null && encoder.encode(JSON.stringify(state)).length > maxPresenceStateBytes) {
        throw new BackendError("too-large", `a presence state is at most ${maxPresenceStateBytes} bytes`);
      }
      desired = state;
      version += 1;
      return publishLatest();
    },

    subscribe(listener) {
      listeners.add(listener);
      if (peers.size > 0) report();
      return () => void listeners.delete(listener);
    },

    close() {
      if (isClosed) return;
      isClosed = true;
      unsubscribe();
      for (const stop of stopTimers) stop();
      listeners.clear();
      // Leave for the others; if this never arrives, the log expires on its own.
      if (desired !== null) void session.run(() => presences.delete({ presenceId: peerId })).catch(() => {});
      desired = null;
    },
  };
}

/** A peer from a presence log of this document, checked field by field: the metadata is another client's, and untrusted. */
function peerFrom(log: Models.Presence, documentId: string): (PresencePeer & { expiresAt: number }) | undefined {
  const { documentId: logDocument, state } = (log.metadata ?? {}) as { documentId?: unknown; state?: unknown };
  if (logDocument !== documentId || typeof log.userId !== "string" || log.userId === "") return undefined;
  if (typeof state !== "object" || state === null || Array.isArray(state)) return undefined;
  // Appwrite doesn't hold others to the cap, so a state over it is dropped here.
  if (encoder.encode(JSON.stringify(state)).length > maxPresenceStateBytes) return undefined;
  const expiresAt = Date.parse(log.expiresAt ?? "");
  const updatedAt = Date.parse(log.$updatedAt);
  if (!Number.isFinite(expiresAt) || !Number.isFinite(updatedAt)) return undefined;
  return {
    peerId: log.$id,
    // Appwrite set `userId` from the session that wrote the log, never from what the client sent.
    actor: { kind: "user", id: log.userId },
    isVerified: true,
    state: state as PresenceState,
    updatedAt,
    expiresAt,
  };
}
