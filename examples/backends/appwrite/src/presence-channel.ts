// The @molat/backend PresenceChannel on Appwrite Presences and Realtime. Each open channel is one presence log, which
// Appwrite stamps with the signed-in user's id: that id is the peer's actor, so peers are verified. The document and
// the state travel in the log's metadata. Realtime announces every change; a periodic list catches what it missed
// (before its socket was up, or during a reconnect), and moves a peer only forward in time.
import { BackendError, maxPresenceStateBytes, presenceTiming, type PresenceChannel, type PresencePeer, type PresenceState } from "@molat/backend";
import { Channel, Permission, Presences, Query, Role, type Models } from "appwrite";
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

/** Most peers shown for one user (one per tab), so one user's flood of presence logs can't bury the others. */
export const maxPeersPerActor = 8;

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
  // When each peer that left (or went stale) was last updated, so a list that still returns its log doesn't bring it
  // back. `at` is when it left or a list last returned it, so it is forgotten a minute after its log is gone.
  const departed = new Map<string, { updatedAt: number; at: number }>();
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
    const peer = isGone ? undefined : peerFrom(log, documentId, settings.memberLabel, timer.now());
    if (!peer) {
      if (peers.delete(log.$id)) report();
      const updatedAt = Date.parse(log.$updatedAt);
      // Only this document's departures matter here; they are forgotten after a minute (see the sweep).
      if (isGone && Number.isFinite(updatedAt) && (log.metadata as { documentId?: unknown } | null)?.documentId === documentId) {
        departed.set(log.$id, { updatedAt, at: timer.now() });
      }
      return;
    }
    if (admit(log.$id, peer)) report();
  }

  /** Adds or replaces a peer, keeping at most `maxPeersPerActor` per user: the most recently updated. */
  function admit(id: string, peer: PresencePeer & { expiresAt: number }): boolean {
    let count = 0;
    let oldest: [string, PresencePeer] | undefined;
    for (const [otherId, other] of peers) {
      if (otherId === id || other.actor.id !== peer.actor.id) continue;
      count++;
      if (!oldest || other.updatedAt < oldest[1].updatedAt) oldest = [otherId, other];
    }
    if (count >= maxPeersPerActor && oldest) {
      if (oldest[1].updatedAt >= peer.updatedAt) return false;
      peers.delete(oldest[0]);
    }
    peers.set(id, peer);
    return true;
  }

  /** What a list found: older than what Realtime already brought, or than a departure, it changes nothing. */
  function seeListed(logs: readonly Models.Presence[]): void {
    let changed = false;
    for (const log of logs) {
      const peer = log.$id === peerId ? undefined : peerFrom(log, documentId, settings.memberLabel, timer.now());
      if (!peer) continue;
      const left = departed.get(log.$id);
      if (left && peer.updatedAt <= left.updatedAt) {
        left.at = timer.now();
        continue;
      }
      if (peer.updatedAt <= (peers.get(log.$id)?.updatedAt ?? -Infinity)) continue;
      changed = admit(log.$id, peer) || changed;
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
  // Every present log, a page at a time (at most 10 pages: a bigger project should query by document instead).
  async function listAll(): Promise<Models.Presence[]> {
    const all: Models.Presence[] = [];
    for (let page = 0; page < 10; page++) {
      const after = all.at(-1)?.$id;
      const { presences: logs } = await presences.list({ queries: [Query.limit(100), ...(after ? [Query.cursorAfter(after)] : [])] });
      all.push(...logs);
      if (logs.length < 100) break;
    }
    return all;
  }

  const listPresent = () =>
    void session.run(() => listAll()).then(
      (list) => {
        if (!isClosed) seeListed(list);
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
      for (const [id, peer] of peers) {
        if (peer.expiresAt > now) continue;
        peers.delete(id);
        departed.set(id, { updatedAt: peer.updatedAt, at: now });
        changed = true;
      }
      for (const [id, left] of departed) if (now - left.at > 60_000) departed.delete(id);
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
      // Leave for the others, after any publish still in flight, so it can't bring this peer back. If the leave never
      // arrives, the log expires on its own.
      if (desired !== null) {
        desired = null;
        version += 1;
        void publishLatest().catch(() => {});
      }
    },
  };
}

/** A peer from a presence log of this document, checked field by field: the metadata is another client's, and untrusted. */
function peerFrom(log: Models.Presence, documentId: string, memberLabel: string, receivedAt: number): (PresencePeer & { expiresAt: number }) | undefined {
  // Any signed-in user of the project can write a log that members can read (`read("users")`). Appwrite lets a writer
  // grant only roles they hold, so a log readable by the member label was written by a member.
  if (!Array.isArray(log.$permissions) || !log.$permissions.includes(Permission.read(Role.label(memberLabel)))) return undefined;
  const { documentId: logDocument, state } = (log.metadata ?? {}) as { documentId?: unknown; state?: unknown };
  if (logDocument !== documentId || typeof log.userId !== "string" || log.userId === "") return undefined;
  if (typeof state !== "object" || state === null || Array.isArray(state)) return undefined;
  // Appwrite doesn't hold others to the cap, so a state over it is dropped here.
  if (encoder.encode(JSON.stringify(state)).length > maxPresenceStateBytes) return undefined;
  const updatedAt = Date.parse(log.$updatedAt);
  if (!Number.isFinite(updatedAt)) return undefined;
  // Stale after `staleAfterMs` without news, by this client's clock: the publisher's clock may differ.
  const expiresAt = receivedAt + presenceTiming.staleAfterMs;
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
